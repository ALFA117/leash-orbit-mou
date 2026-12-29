# Use channel-guard in your own smart account

channel-guard is a policy contract for OpenZeppelin smart accounts (`stellar-accounts` 0.8). Attach it to the rule that holds your agent's key. The agent can then pay only through one-way payment channels to providers you approved, or directly to merchants you approved, within your limits.

It knows nothing about Pepe or AI. One deployed contract serves many accounts: budgets, limits, approvals and channels are stored per account, and every use checks the rule that wrote them.

> Not audited, and tested on testnet only. Do not use it with real money yet.

This guide describes **channel-guard v6** and **pepe-account v6**, the versions in [`deployments/testnet.json`](../deployments/testnet.json) since 2026-12-22. The v5 contracts are listed in [`deployments/testnet.v5.json`](../deployments/testnet.v5.json): v5 has no direct payments, no `set_terms`, `set_merchants`, `channel_info` or `assert_settled`, and its install parameters have no `merchants` or `max_payment`.

## 1. Deploy it

The v6 wasm is in the Stellar Registry on testnet as `unverified/channel-guard` 0.6.0. `stellar-registry download unverified/channel-guard --network testnet -o channel_guard.wasm` gets the same bytes we deployed (sha256 `34140a6b…`); building from source with `stellar contract build --locked` gives them too.

```bash
stellar contract build --locked
stellar contract deploy --wasm target/wasm32v1-none/release/channel_guard.wasm --source YOUR_KEY --network testnet
```

You also need a one-way channel factory. `scripts/deploy-testnet.sh` deploys one.

## 2. Attach it to the agent's rule

Give your account two rules: one for the owner's key with no policy, and one for the agent's key with channel-guard as its only policy. [`contracts/pepe-account`](../contracts/pepe-account) does both in its constructor. The install parameters (`GuardParams`) are:

| Field | Meaning |
|---|---|
| `factory` | the channel factory the agent must use |
| `token` | the only token it may move, for example USDC. Must differ from `factory` |
| `providers` | who it may open channels to, at most 20 |
| `commitment_key` | the ed25519 public key (32 bytes) that signs the agent's vouchers. Every channel must be opened for it, and only channels opened for the current key take new money. Keep its secret apart from the agent's signing key |
| `daily_limit` | most it may send per UTC day, channel deposits and direct payments together, in token base units (USDC has 7 decimals). More than 0 |
| `max_refund_wait` | longest refund wait it may accept, in ledgers. More than 0 |
| `merchants` | who it may pay directly with `token.transfer` (for example x402 "exact" payments), at most 20 |
| `max_payment` | largest single direct payment, from 0 to `daily_limit`. 0 turns direct payments off |

Install refuses invalid parameters with 4111 and creates the rule's day counter, so that a direct payment never creates a storage entry.

**The agent's key must not be in any other rule.** A second rule without channel-guard would be a way around it. pepe-account refuses an agent key that is also an owner (`AgentIsOwner`, 4200), comparing keys the way the verifier canonicalizes them. It compares only keys of the same verifier contract, so give the owner and the agent different keys, whatever the verifier.

### Settle approvals in the same signed tree

`__check_auth` receives every call of the signed tree, including calls the transaction never makes. When the policy approves an `open` or a `top_up`, it writes an approval that the deposit then uses. An approval is valid only in the ledger that wrote it, but within that ledger an agent could sign an `open`, hide it under another call, and later send a bare transfer to the channel's address while no channel exists there yet.

So after the OpenZeppelin checks, your account should ask the guard whether an approval is still pending, whenever a rule that carries the guard signed. pepe-account v6 does this (simplified from [`contract.rs`](../contracts/pepe-account/src/contract.rs)):

```rust
fn __check_auth(e: Env, payload: Hash<32>, signatures: AuthPayload, contexts: Vec<Context>)
    -> Result<(), SmartAccountError>
{
    smart_account::do_check_auth(&e, &payload, &signatures, &contexts)?;
    // true if a signed rule is the agent rule, or any rule whose policies include GUARD
    if a_guarded_rule_signed(&e, &signatures.context_rule_ids) {
        GuardClient::new(&e, &GUARD).assert_settled(&e.current_contract_address());
    }
    Ok(())
}
```

`assert_settled` is read-only and refuses with 4110 while an approval of this ledger waits for its deposit, so the whole signed tree fails and nothing it approved is left behind. Call it **only for rules that carry the guard**: the owner's calls to the guard's setters run with the guard on the stack, and calling it again from `__check_auth` would be refused as re-entry.

A third-party wallet that does not make this call keeps the weaker guarantee: approvals die with their ledger. The agent can then park money at the address of a channel it approved but never deployed. Section 7 shows how the owner gets it back.

On such a wallet, **do not change the token with `set_terms` while the rule has channels**. The guard does not compare a channel's own token with the new one, so a stolen agent key could hide a `top_up` under another call and send the new token into a channel of the old one. That channel only moves its own token, so nobody could take the money out again (up to the daily limit per day, until the owner freezes). Remove the agent's rule with `remove_context_rule` and add a new rule with the new token instead: channels of the old rule are then refused. Wallets that call `assert_settled`, like Pepe's, refuse the hidden call.

pepe-account makes the call for the agent rule its constructor created (`leash()` returns that rule's id and its guard) and for any rule added later with `add_context_rule` whose policies include the same guard. A rule with a *different* channel-guard deployment is not covered; attach the same guard. An account upgraded from v5 has no leash record and makes no call.

There is one pending approval per account, not per rule. On a wallet without `assert_settled`, one rule's pending approval therefore also blocks the other rules' opens and top-ups (4110) until the ledger ends: a one-ledger denial of service that any guarded key on that account can cause. On pepe-account no approval outlives its signed tree, so this cannot happen there.

## 3. What each key can do

| Call | Agent | Owner |
|---|---|---|
| `factory.open`, `channel.top_up` | yes, within the rules | yes |
| `channel.close_start`, `channel.refund` | yes, on channels its rule opened, even while frozen | yes |
| `token.transfer` | the deposit of its own approved open or top-up, or a direct payment to a merchant | yes |
| channel-guard setters (section 4) | no | yes |
| anything else | no | yes |

To freeze the agent, call `set_frozen(true, rule_id, account)`; `set_frozen(false, …)` unfreezes it. While frozen the agent can close channels and take money back, but cannot open one, add money to one or pay a merchant. The lists and the limits are kept. In this repo: `pnpm freeze` and `pnpm unfreeze` (or `pnpm run owner freeze|unfreeze`). They need only the owner's key, and a funded account to pay the fee (`FEE_PAYER_SECRET` in `.env.testnet.owner`, else the owner's key as a G account); fund it before you need it.

## 4. Change the settings

Every setter is owner only: it calls `smart_account.require_auth()`, so it needs a signature that satisfies a rule without channel-guard. Each takes `(…, context_rule_id, smart_account)` and publishes an event.

| Setter | Changes |
|---|---|
| `set_providers(providers)` | the providers. A removed provider's channels take no new money, but still close and refund |
| `set_provider_limit(provider, limit)` | a daily cap for one provider's channels, inside the daily limit. 0 removes it |
| `set_daily_limit(daily_limit)` | the daily limit. Not below `max_payment` |
| `set_commitment_key(commitment_key)` | the voucher key. Channels opened for the old key take no new money (4115), but still close and refund |
| `set_merchants(merchants, max_payment)` | the merchants and the largest single direct payment |
| `set_terms(factory, token, max_refund_wait)` | the factory, the token and the longest refund wait. Limits are in token base units, so review them when the token changes. Without `assert_settled`, use a new rule for a new token (section 2) |
| `set_frozen(frozen)` | the emergency stop |

Today's spend, the freeze, provider limits and channel records are never reset by a setter.

**Never call `remove_policy` on the agent's rule.** Until the policy is added again, that rule has a signer and no policy, and the agent key can move any amount. To change the factory, the token or the refund wait, use `set_terms`. To retire an agent, remove its whole rule with `remove_context_rule`. Either way the guard's `uninstall` deletes only the rule's parameters: today's spend, the freeze, provider limits and channel records stay, so removing and adding the policy again cannot reset the budget or lift a freeze.

## 5. Read the state

Anyone can call these:

| Getter | Returns |
|---|---|
| `params(rule_id, account)` | the `GuardParams` |
| `frozen(rule_id, account)` | whether the owner froze the rule |
| `spent_today(rule_id, account)` | what was charged today (UTC): deposits and direct payments, signed ones that never ran included (section 6) |
| `provider_limit(rule_id, account, provider)` | that provider's daily cap, if any |
| `provider_spent_today(rule_id, account, provider)` | what went into that provider's channels today |
| `channel_info(account, channel)` | `ChannelInfo { provider, commitment_key, salt, rule_id }` of a channel the policy approved |
| `channel_provider(account, channel)` | just the provider |
| `channel_address(factory, account, salt)` | the address the factory deploys for that salt |
| `assert_settled(account)` | nothing; refuses with 4110 while an approval of this ledger is pending |

One more function needs no signature: `keep_alive(account, rule_id)` renews the rule's parameters and freeze flag to 90 days and its day counter to 30 days. Whoever calls it pays the rent. See section 9.

## 6. Events

Every event has the topics `[name, smart_account, context_rule_id]`.

| Event | Data | When |
|---|---|---|
| `guard_installed` | `params` | the policy was attached to a rule |
| `guard_uninstalled` | none | the policy left a rule (only its parameters were deleted) |
| `channel_approved` | `channel`, `provider`, `amount`, `spent_today`, `salt`, `commitment_key`, `wait` | an `open` passed every check |
| `top_up_approved` | `channel`, `amount`, `spent_today` | a `top_up` passed every check |
| `providers_changed` | `providers` | `set_providers` |
| `provider_limit_changed` | `provider`, `limit` | `set_provider_limit` |
| `daily_limit_changed` | `daily_limit` | `set_daily_limit` |
| `commitment_key_changed` | `commitment_key` | `set_commitment_key` |
| `merchants_changed` | `merchants`, `max_payment` | `set_merchants` |
| `terms_changed` | `factory`, `token`, `max_refund_wait` | `set_terms` |
| `freeze_changed` | `frozen` | `set_frozen` |

`channel_approved` and `top_up_approved` mean the budget was charged. The money moves in the same transaction, as the token's `transfer` event and the channel's own `open` event. A direct payment publishes no guard event at all: the token's `transfer` event is the only one, which is what x402 facilitators expect.

### `channel_approved` does not prove that a channel exists

**Do not count a channel as open from `channel_approved` alone.** On v6 the event can name a channel that was never created. Confirm it first (below).

**Why: the known v6 gap.** Any payment the agent signs is charged when it is authorized, even if the transaction never runs it: an `open`, a `top_up` or a direct payment to an approved merchant. No money moves and nothing can be stolen; its only effect on money is that it uses up the account's own daily budget.

channel-guard runs inside the account's `__check_auth`. There it sees every call the agent's key signed, including calls the transaction never makes ("hidden" calls under another root call). When it sees a signed `factory.open` that passes every check, it charges today's budget (and the provider's share), writes the channel record (`channel_info`) and publishes `channel_approved`. If the signed tree also holds the deposit transfer, nothing is left pending, so `assert_settled` passes too. So a hidden `open` that carries its own deposit is accepted: the budget is used up and `channel_approved` is published, but no contract is deployed and no money moves. A hidden `top_up` with its own deposit does the same with `top_up_approved`. A hidden `transfer` to an approved merchant (at most `max_payment` each) is charged too, with no event and no record. Four tests pin this behaviour in [`contracts/channel-guard/src/test.rs`](../contracts/channel-guard/src/test.rs): `known_gap_hidden_full_open_is_accepted_and_charges_the_budget_but_moves_nothing`, `known_gap_after_a_hidden_full_open_its_salt_cannot_be_opened`, `known_gap_hidden_full_top_up_is_accepted_and_charges_the_budget_but_moves_nothing` and `known_gap_hidden_merchant_transfer`.

Nothing can be stolen this way. No contract exists at the phantom address. A later plain transfer to it is refused, because no approval is pending. Opening the same salt again fails with `#4113`. A thief with the agent's key could already use up the budget by opening real channels to approved providers or paying approved merchants. So the extra harm is the false event and the used budget.

**How to confirm an open.** The channel factory publishes no event of its own (`contracts/channel-factory` emits none). The proof is in the same transaction, from the channel itself and the token:

1. the channel's own `open` event, published by its constructor from the `channel` address in `channel_approved`, with the same `from`, `to`, `commitment_key` and `amount`;
2. the token's `transfer` event from the account to that address, for `amount`;
3. after the transaction, a contract instance at that address that runs the channel code (wasm `0fe19fca…4f45` in this deployment).

Example (testnet): the open [`c42a14e8…`](https://stellar.expert/explorer/testnet/tx/c42a14e89cd593e074df2daf5ed638ac9e56cf21692cb31e47bdbbe53552d54c) has all three: `channel_approved` from channel-guard `CAFFXWGE…`, a USDC `transfer` of 0.5 to `CDP66VWD…`, and the `open` event of `CDP66VWD…` with voucher key `fc24997b…`. `pnpm verify-close <close hash> --open <open hash>` checks these links for a channel that was later cashed (see [evidence/v6-run](evidence/v6-run/README.md)). For `top_up_approved`, check the token's `transfer` from the account to the channel in the same transaction; the channel's `top_up` publishes no event of its own.

**The fix, planned for v7 (not built).** Two ways. (a) In channel-guard, for channels only: charge the budget, write the record and publish the event only when the deposit really runs, so `__check_auth` records a pending charge and the deposit transfer into the channel (from its constructor or `top_up`) confirms it. It cannot cover a direct merchant payment, which calls no contract of ours after it is authorized. (b) In the account, for all three payments: refuse a guarded signature that holds more than one operation. The guard is given one signed call at a time, so this check belongs in the account's `__check_auth`, which is given all of them at once, root call first. The root call must be `factory.open`, `channel.top_up`, a `token.transfer` to an approved merchant (direct payments, section 3, must keep working), `close_start` or `refund`, with nothing else signed except that call's own constructor and deposit. (a) needs a new channel-guard that the owner attaches, because channel-guard cannot be upgraded. (b) needs new account code (pepe-account can be upgraded by its owner) and no new guard, but like `assert_settled` it protects only the wallets that add it. Until then the v6 contract stays as deployed (wasm `34140a6b…fc5f`), and indexers should confirm as above. See [MAINNET.md](MAINNET.md#note-for-indexers-confirm-channel_approved), steps 1 and 2.

## 7. Recover money parked at a channel address

Only possible on a wallet that does not call `assert_settled`, or for a rule it does not make the call for (section 2). If an approved channel was never deployed but received a transfer, its address holds money that nobody can move yet. The owner gets it back with the channel's salt, from `channel_info` or the `channel_approved` event:

1. Through the owner's rule, call `factory.open(salt, token, account, any_key, account, 0, 0)`. With the same salt and funder, the factory deploys the channel at that same address; recipient is the account itself, no deposit, no wait.
2. Call `channel.close_start()`, then `channel.refund()`. The refund sends the channel's whole balance to the account.

`on_a_plain_wallet_the_owner_recovers_parked_money_with_the_salt` in [`contracts/channel-guard/src/test.rs`](../contracts/channel-guard/src/test.rs) does exactly this.

## 8. Errors

| Code | Name | Meaning |
|---|---|---|
| 4100 | NotInstalled | the rule has no channel-guard parameters |
| 4101 | AlreadyInstalled | the rule already has them |
| 4102 | NotAllowed | the call is not one the policy admits |
| 4103 | NoSigner | no signer of the rule authenticated |
| 4104 | ProviderNotApproved | the provider is not on the list, or was removed |
| 4105 | BudgetExceeded | over the daily limit |
| 4106 | InvalidAmount | zero or negative amount |
| 4107 | WrongChannelTerms | wrong token or funder |
| 4108 | WaitTooLong | refund wait over the maximum |
| 4109 | UnknownChannel | not a channel this rule opened |
| 4110 | UnexpectedTransfer | a deposit no open or top-up announced, or an approval left pending (`assert_settled`) |
| 4111 | InvalidParams | a limit, list or term is invalid |
| 4112 | ProviderBudgetExceeded | over this provider's daily limit |
| 4113 | ChannelExists | this salt already produced a channel |
| 4114 | Frozen | the owner froze the agent |
| 4115 | CommitmentKeyNotApproved | the channel's voucher key is not the one the owner pinned |
| 4116 | MerchantNotApproved | a direct payment to an address that is not an approved merchant |
| 4117 | PaymentTooLarge | a direct payment over `max_payment`, or direct payments are off |
| 4200 | AgentIsOwner | pepe-account: the agent's key is also an owner key |

The network reports a policy failure as a generic `Error(Auth, InvalidAction)`. The real code is in the diagnostic events. [`src/lib/soroban.ts`](../src/lib/soroban.ts) reads it, and `explain()` in [`src/lib/explain.ts`](../src/lib/explain.ts) names it (4116, 4117 and 4200 are new in v6).

v5 answered 4110 to any bare transfer. v6 treats a transfer that no approval expects as a direct payment, so a transfer to a provider, to a channel or to a stranger now fails with 4116.

## 9. What it does not do

- **It does not check vouchers.** They are signed off-chain, so money already inside an open channel can be spent with that provider until the channel closes. Keep deposits small. Ours are 0.5 USDC.
- **The day is a UTC calendar day.** The budget resets at 00:00 UTC, not 24 hours after the first payment, so up to twice the daily limit can leave within seconds around midnight UTC.
- **It sees calls that are never made.** On pepe-account a signed tree that leaves an approval pending fails whole. On other wallets an unused approval still uses up the day's budget, and it lives until the end of its ledger. On every wallet, a complete payment that is signed but never made is charged to the day's budget (section 6).
- **Provider limits cover channels only.** A merchant that is also a provider can be paid directly up to `max_payment` at a time, within the daily limit.
- **The factory's admin is trusted.** Whoever holds that key can change the code of future channels. Use a factory whose admin you control.
- **The budget counts what leaves, not what is spent.** Money that comes back from a channel does not free up today's budget.
- **One channel operation per transaction.** A second one while the first is unfinished is refused.
- **Records expire if unused.** Channel records and day counters live 30 days and settings 90 days. Each renewal happens only when the entry runs low (under 7 days for records and counters, under 30 for settings). `open` and `top_up` renew their channel record and the day counter; every channel operation (`open`, `top_up`, `close_start`, `refund`) and every owner setter renews the parameters. A provider's own cap is renewed only by calling `set_provider_limit` again when it has under 30 days left, and the freeze flag only by `keep_alive` or `set_frozen(true)`. Direct payments renew nothing. Direct payments skip renewal on purpose, so the guard adds no rent to an x402 payment, which means an agent that only pays merchants needs the owner or a keeper to call `keep_alive` now and then (once every few weeks is enough). Since Protocol 23 an archived entry is restored automatically when a transaction needs it, but that transaction pays the restore fee, which can exceed an x402 facilitator's fee cap, so the payment would be rejected.
- **The account's own records add rent too.** `keep_alive` covers only the guard's records. The OpenZeppelin account renews its rule, signer and policy records to 30 days once they fall below 29, its USDC balance renews the same way, and the payment pays that rent. On public Pepe that is about 15,000 stroops per idle day (simulated on 2026-12-25), so after roughly two idle days an x402 payment can pass a 50,000-stroop ceiling. Extend those entries ahead of time with `stellar contract extend --key-xdr`; anyone can pay for it. We did it for public Pepe on 2026-12-25, for 90 days ([rule records](https://stellar.expert/explorer/testnet/tx/f3a588bb90f9ba2227fac6d1e8132e927b2d3e2bb3b407f85321cdacda3327ea), [USDC balance](https://stellar.expert/explorer/testnet/tx/3e4455f4708c0232f4a55cc90ba2449f0a9e55cab9d3d2a5bfa3caf75b993fe1)): the simulated fee went from 40,761 to 19,514 stroops.
- **It cannot be upgraded.** A new version is a new contract that the owner attaches.
