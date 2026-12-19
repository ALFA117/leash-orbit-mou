# Use channel-guard in your own smart account

channel-guard is a policy contract for OpenZeppelin smart accounts (`stellar-accounts` 0.8). Attach it to the rule that holds your agent's key. The agent can then pay only through one-way payment channels, to providers you approved, within your limits.

It knows nothing about Pepe or AI. One deployed contract serves many accounts: budgets, limits and channels are stored per account and per rule.

> Not audited, and tested on testnet only. Do not use it with real money yet.

## 1. Deploy it, or use ours on testnet

Our testnet address is `channelGuard` in [`deployments/testnet.json`](../deployments/testnet.json). To deploy your own:

```bash
stellar contract build --locked
stellar contract deploy --wasm target/wasm32v1-none/release/channel_guard.wasm --source YOUR_KEY --network testnet
```

You also need a one-way channel factory. `scripts/deploy-testnet.sh` deploys one.

## 2. Attach it to the agent's rule

Give your account two rules: one for the owner's key with no policy, and one for the agent's key with channel-guard as its policy. [`contracts/pepe-account`](../contracts/pepe-account) does both in its constructor. The install parameters are:

| Field | Meaning |
|---|---|
| `factory` | the channel factory the agent must use |
| `token` | the only token it may deposit, for example USDC |
| `providers` | who it may open channels to, at most 20 |
| `commitment_key` | the ed25519 public key (32 bytes) that signs the agent's vouchers. Every channel must be opened for it. Keep its secret apart from the agent's signing key |
| `daily_limit` | most it may deposit per UTC day, in token base units (USDC has 7 decimals) |
| `max_refund_wait` | longest refund wait it may accept, in ledgers |

**The agent's key must not be in any other rule.** A second rule without channel-guard would be a way around it.

## 3. What each key can do

| Call | Agent | Owner |
|---|---|---|
| `factory.open`, `channel.top_up` | yes, within the rules | yes |
| `channel.close_start`, `channel.refund` | yes, on channels the policy approved | yes |
| `token.transfer` | only the deposit of an approved open or top-up | yes |
| `set_providers`, `set_daily_limit`, `set_provider_limit`, `set_frozen`, `set_commitment_key` | no | yes |
| anything else | no | yes |

To freeze the agent, call `set_frozen(true, rule_id, account)`; `set_frozen(false, …)` unfreezes it. While frozen the agent can close channels and take money back, but cannot open one or add money to one. The provider list and the limits are kept. In this repo: `pnpm freeze` and `pnpm unfreeze`.

Anyone can read `params`, `frozen`, `spent_today`, `provider_limit`, `provider_spent_today` and `channel_provider`.

## 4. Errors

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
| 4109 | UnknownChannel | the policy did not approve this channel |
| 4110 | UnexpectedTransfer | a transfer that no open or top-up announced |
| 4111 | InvalidParams | a limit or list is invalid |
| 4112 | ProviderBudgetExceeded | over this provider's daily limit |
| 4113 | ChannelExists | this salt already produced a channel |
| 4114 | Frozen | the owner froze the agent |
| 4115 | CommitmentKeyNotApproved | the channel's voucher key is not the one the owner pinned |

The network reports a policy failure as a generic `Error(Auth, InvalidAction)`. The real code is in the diagnostic events. [`src/lib/soroban.ts`](../src/lib/soroban.ts) reads it, and `explain()` in [`src/lib/explain.ts`](../src/lib/explain.ts) names it.

## 5. What it does not do

- **It does not check vouchers.** They are signed off-chain, so money already inside an open channel can be spent with that provider until the channel closes. Keep deposits small. Ours are 0.5 USDC.
- **It sees calls that are never made.** The agent can sign a call and not make it, and that still uses up the day's budget. Such an approval cannot be used in a later ledger.
- **The factory's admin is trusted.** Whoever holds that key can change the code of future channels. Use a factory whose admin you control.
- **The budget counts deposits, not spending.** Money that comes back from a channel does not free up today's budget.
- **One channel operation per transaction.** A second one in the same transaction, or in the same ledger while the first is unfinished, is refused.
- **It cannot be upgraded.** A new version is a new contract that the owner attaches.
