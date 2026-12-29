# Path to mainnet and adoption

**Today:** testnet only, with Circle's testnet USDC. Not audited. No paying customers: every run in this repo was ours. We will not put real money in it before an audit. No dates: a step is done when it is done. The summary is the 2-minute read; detail follows.

## Summary

| # | Step | Status today |
|---|---|---|
| 1 | Audit of channel-guard and pepe-account | not started |
| 2 | Close the two known v6 gaps in new contract code | fixes designed, none built |
| 3 | Mainnet USDC | asset and contract identified; deploy scripts are testnet only |
| 4 | Channel factory behind a multisig, or code pinned in the guard | not started |
| 5 | A keeper that calls `keep_alive` | the command exists; nothing runs it on a schedule |
| 6 | A rolling budget window instead of the UTC day | not started |
| 7 | A verified Stellar Registry name | unverified name published on testnet |
| 8 | A proposal upstream to OpenZeppelin | [feature request #1083](https://github.com/OpenZeppelin/stellar-contracts/issues/1083) opened on 2026-12-29; no reply yet |
| 9 | Pilots through the OpenAI-style gateway | gateway tested on testnet with the OpenAI SDK; no tool calls yet; no pilot partner |
| 10 | More providers | [provider guide](SELL-PER-TOKEN.md) written; price and input policy are settings; no MPP credentials |
| 11 | An owner command that gives Pepe a new key after `pnpm rescue` | not built; the call it needs has a working example |

## The steps

**1. An audit.** Scope, smallest first:

- **channel-guard's auth paths** (`contracts/channel-guard/src/guard.rs`): `enforce` and the calls it admits (`factory.open`, `channel.__constructor`, `channel.top_up`, `close_start`, `refund`, the deposit transfer, a direct payment to a merchant), the owner-only setters, `install` and `uninstall`.
- **`assert_settled`** and the call to it at the end of pepe-account's `__check_auth` (`contracts/pepe-account/src/contract.rs`).
- **Address prediction**: `channel_address` must give the address the factory really deploys, and a salt can be used only once (`#4113`).
- **The budget gap**: any complete payment the agent signs is charged when it is authorized, even if the transaction never runs it: an `open` or a `top_up` that carries its own deposit transfer, or a direct payment to an approved merchant. No money moves and nothing can be stolen; its only effect on money is that it uses up Pepe's own daily budget. A hidden merchant payment publishes no event. A hidden `open` publishes `channel_approved` for a channel that is never created; a hidden `top_up` publishes `top_up_approved`. Four tests pin it (`known_gap_*` in `contracts/channel-guard/src/test.rs`).
- **The refund gap**: a thief with the agent key can repeat `close_start` and keep a channel's refund from coming back, also while Pepe is frozen. No money is lost ([SECURITY.md](../SECURITY.md#known-limits-not-vulnerabilities-on-their-own)).
- **pepe-account**: the agent key can never sit in an owner rule (`#4200`), and the agent's rule can never authorize `upgrade`.
- **Storage lifetimes**: what happens when an entry is archived and later restored.

**2. Close the v6 gaps.** The budget gap has two candidate fixes, neither built. (a) In channel-guard, charge the budget only when the deposit transfer really runs. This covers channels only: a direct merchant payment calls no contract of ours after it is authorized, so nothing could confirm it. (b) In the account, refuse a guarded signature that holds more than one operation. The guard is given one signed call at a time, so it cannot make this check; pepe-account's `__check_auth` is given all of them at once, root call first. The root call must be `factory.open`, `channel.top_up`, a `token.transfer` to an approved merchant, `close_start` or `refund`, and nothing else may be signed with it except that call's own constructor and deposit. This covers all three payments, because the root call of a signature that is used does run. (a) needs a new channel-guard that the owner attaches, because channel-guard cannot be upgraded. (b) needs new account code and no new guard: the owner can upgrade pepe-account in place, but every other wallet would have to add the same check, as with `assert_settled`. Either one needs the same tests and attacks as v6.

The refund gap needs a new guard: it would record a channel's first `close_start` and refuse a second one from the agent's rule, while still allowing `refund`. The same release could make `AgentIsOwner` compare raw key bytes, so one key under two verifier contracts is refused too. Neither is built.

The same version should also compare a channel's own token with the rule's token in `top_up`, so that a token change cannot strand money on wallets that do not call `assert_settled` ([SECURITY.md](../SECURITY.md#known-limits-not-vulnerabilities-on-their-own)).

**3. Mainnet USDC.** Circle's USDC on mainnet is `USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN` (home domain `circle.com`), Stellar Asset Contract `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75`. Read from Horizon mainnet on 2026-12-24: `curl "https://horizon.stellar.org/assets?asset_code=USDC&asset_issuer=GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"`. The guard takes the token at install or through `set_terms`. Both USDCs have 7 decimals, so limits keep their meaning. The TypeScript side reads `deployments/<network>.json` (`LEASH_NETWORK`), but `scripts/deploy-testnet.sh` and `src/owner/approve-provider.ts` are testnet only (friendbot, the testnet DEX swap and the testnet USDC issuer are written into them).

**4. Factory admin.** Today the channel factory's admin is the deployer's key, and it can change the code of future channels. On mainnet the admin should be a multisig, or a new guard should pin the channel code (a `channel_wasm_hash` checked at `open`). Our provider already refuses any channel whose code it does not know (`refusal` in `src/provider/provider.ts`).

**5. A keeper for `keep_alive`.** In `guard.rs`, owner settings live 90 days and are renewed below 30 (`SETTINGS_TTL_*`); channel records and day counters live 30 days and are renewed below 7 (`RECORD_TTL_*`). `open` and `top_up` renew records and day counters; channel operations and owner setters renew the rule's parameters. `keep_alive` also renews the freeze flag and the day counter. A provider's own cap is renewed only by setting it again with under 30 days left, or with `stellar contract extend --key-xdr`; an archived cap is restored when it is next needed, not ignored. Direct payments renew nothing, so they add no rent to an x402 payment. An agent that only pays merchants needs someone to call `keep_alive`; it needs only a fee payer, no owner signature: `stellar contract invoke --id <guard> --source <any funded key> --network testnet -- keep_alive --smart_account <account> --context_rule_id <rule>` (here: `pnpm run owner keep-alive`). A weekly job with a throwaway fee payer is enough; none runs yet. Contract instances and wasm code expire too: `pnpm verify-live` fails below 10 days left; `stellar contract extend` renews them.

**6. A rolling budget window.** The budget is a UTC calendar day (`today()` is `timestamp / 86400`), so up to twice the daily limit can leave around midnight UTC. A rolling 24-hour window (for example 24 hourly buckets) closes this, at more storage per charge, in a new guard version.

**7. A verified Registry name.** channel-guard v6 is published on testnet as `unverified/channel-guard` 0.6.0 ([publish tx `9afbbf6f…`](https://stellar.expert/explorer/testnet/tx/9afbbf6ff4d630ce6460491cc45cedefdb30494246e0c33adb2210d1adb99392)); `stellar-registry fetch-hash unverified/channel-guard --network testnet` returns the deployed hash `34140a6b…`. A verified name needs approval from the registry's governance. We have not asked; we would ask for the audited version.

**8. Upstream to OpenZeppelin.** OpenZeppelin's `spending_limit` caps the amount, and `recipient_guard` (#1008, pre-release v0.9.0-rc.1) allows known addresses. Neither covers a recipient that does not exist yet, such as a payment channel. channel-guard attaches to any OpenZeppelin smart account. To stop a hidden open from leaving an approval pending, the account must also call `assert_settled` at the end of `__check_auth`, only for rules that carry the guard, so it also needs a check of which rule signed ([USE-CHANNEL-GUARD.md §2](USE-CHANNEL-GUARD.md#settle-approvals-in-the-same-signed-tree)). Only pepe-account does today; another wallet keeps the weaker guarantee described there. Even on pepe-account, indexers must still confirm `channel_approved` ([note below](#note-for-indexers-confirm-channel_approved)). On 2026-12-29 we opened a feature request, [OpenZeppelin/stellar-contracts #1083](https://github.com/OpenZeppelin/stellar-contracts/issues/1083), with both ideas: a settle check (`assert_settled`) run after the policies, and a policy for deposits to a predicted contract address. No reply yet.

**9. Pilots through the gateway.** `pnpm gateway` lets an app that uses the OpenAI SDK pay per token by changing its base URL. It was tested with the official OpenAI SDK on testnet on 2026-12-16 (README, "Use it in your own app"). First pilots: apps that ask for plain text (chat, summaries, batch writing) and accept an OpenAI-compatible base URL. Agent frameworks that send `tools` need tool-call support in the gateway first; today it answers HTTP 400. No framework beyond the OpenAI SDK has been tested, and there is no pilot partner yet.

**10. More providers.** [SELL-PER-TOKEN.md](SELL-PER-TOKEN.md) shows how to run the provider in front of any OpenAI-style model server. The price is a setting: `PRICE_PER_TOKEN` on the provider, `MAX_PRICE_PER_TOKEN` on Pepe, and the same for prompts with `INPUT_PRICE_PER_TOKEN`, `MAX_INPUT_PRICE_PER_TOKEN` and `MAX_INPUT_TOKENS`. Open gaps: the smallest price is 1 base unit per token ($0.10 per million), so pricing per 1,000 tokens would be needed below that, and our provider does not accept MPP credentials.

**11. A new agent key after a rescue.** `pnpm rescue` removes the agent's rule, so Pepe cannot pay again until the owner installs a new rule with a new key. No command does that yet: the owner calls `add_context_rule` by hand and writes the rule's id and key in the deployment file ([OPERATIONS.md](OPERATIONS.md#owner-controls-from-the-terminal)). A working example of the call, with channel-guard as the rule's only policy, is step 4 of [interop/sak/demo.ts](../interop/sak/demo.ts); it uses Smart Account Kit on its own wallet, not Pepe's account. An `owner new-agent` command would do all of it, and needs its own tests and a rehearsal on testnet.

## Note for indexers: confirm `channel_approved`

Because of the budget gap (step 1), channel-guard can publish `channel_approved` for a channel that is never created: a hidden `open` with its own deposit charges the budget and publishes the event inside `__check_auth`, but the transaction never makes those calls. So `channel_approved` alone does not prove that a channel exists or that money moved. Before trusting it, check that a contract instance exists at the event's `channel` address with the expected channel code, and that the same transaction has the channel's own `open` event and the token's `transfer` to that address. For `top_up_approved`, check the token's `transfer` to the channel in the same transaction.
