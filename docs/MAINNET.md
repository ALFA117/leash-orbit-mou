# Path to mainnet and adoption

Where Leash Orbit Mou stands today, and what has to happen before anyone puts real money in it. No dates: each step is done when it is done, and this page says which ones are not started.

**Today.** Testnet only, with Circle's testnet USDC. Not audited. No paying customers: every run in this repo was ours. We will not deploy to mainnet with real money before an audit.

## The steps, in order

**1. An audit.** Scope, smallest first:

- **channel-guard's auth paths** (`contracts/channel-guard/src/guard.rs`): `enforce` and the calls it admits (`factory.open`, `channel.top_up`, `close_start`, `refund`, the deposit transfer, a direct payment to a merchant), the owner-only setters, `install` and `uninstall`.
- **`assert_settled`** (`guard.rs`) and the call to it at the end of pepe-account's `__check_auth` (`contracts/pepe-account/src/contract.rs`): which rules trigger it, and re-entry when the owner calls a setter.
- **Address prediction**: `channel_address` must give the address the factory really deploys for a salt and funder, and a salt can only be used once (`#4113`).
- **The known v6 gap**: a hidden `open` or `top_up` that carries its own deposit transfer is accepted. It moves no money, but it charges the daily budget and publishes `channel_approved` for a channel that is never created. Three tests pin it (`known_gap_*` in `contracts/channel-guard/src/test.rs`). The audit should confirm that nothing can be taken this way, and judge the fix (step 2).
- **pepe-account**: that the agent key can never sit in an owner rule (`#4200`), and that the agent's rule can never authorize `upgrade`.
- **Storage lifetimes**: what happens when an entry is archived and later restored.

**2. Close the v6 gap in a new guard.** Two candidate fixes, neither built: charge the budget only when the deposit transfer really runs, or have pepe-account refuse a guarded signature in which `factory.open` or `channel.top_up` is not the root call. channel-guard cannot be upgraded, so a fix is a new contract that the owner attaches. Each new version needs the same test and attack coverage as v6.

**3. Mainnet USDC.** Circle's USDC on mainnet is `USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN`, home domain `circle.com`, with the Stellar Asset Contract `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75`. We read both from Horizon mainnet on 2026-12-24: `curl "https://horizon.stellar.org/assets?asset_code=USDC&asset_issuer=GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"`. The guard takes the token in its install parameters, or later through `set_terms`. Both USDCs have 7 decimals, so limits keep their meaning. The TypeScript side already reads `deployments/<network>.json` and `.env.<network>*` (`LEASH_NETWORK`), but `scripts/deploy-testnet.sh` and `src/owner/approve-provider.ts` are testnet only: friendbot, the testnet DEX swap and the testnet USDC issuer are written into them.

**4. A factory without an admin, or behind a multisig.** Today the channel factory's admin is the deployer's key, and it can change the code of future channels. On mainnet the admin should be a multisig account, or the guard should pin the channel code: a `channel_wasm_hash` in the install parameters, checked against the factory at `open` (a new guard version). Our provider already refuses any channel whose code it does not know (`refusal` in `src/provider/provider.ts`).

**5. A keeper for `keep_alive`.** The guard keeps owner settings for 90 days, renewed when fewer than 30 are left, and channel records and day counters for 30 days, renewed when fewer than 7 are left (`SETTINGS_TTL_*` and `RECORD_TTL_*` in `guard.rs`). Channel operations and owner setters renew them. Direct payments renew nothing on purpose, so they add no rent to an x402 payment. An agent that only pays merchants therefore needs someone to call `keep_alive`. It needs no owner signature, only a fee payer: `stellar contract invoke --id <guard> --source <any funded key> --network testnet -- keep_alive --smart_account <account> --context_rule_id <rule>` (in this repo, `pnpm run owner keep-alive`). A weekly scheduled job with a throwaway fee payer that holds no rights is enough. Nothing in this repo runs it on a schedule yet. Contract instances and their wasm code expire too: `pnpm verify-live` fails when a contract or wasm code of the current deployment has fewer than 10 days left, and `stellar contract extend` renews it.

**6. A rolling budget window.** The budget is a UTC calendar day (`today()` in `guard.rs` is `timestamp / 86400`), so up to twice the daily limit can leave within seconds around midnight UTC. A rolling 24-hour window, for example 24 hourly buckets, closes this. It costs more storage per charge, and it is a new guard version.

**7. A verified name in the Stellar Registry.** channel-guard v6 is published on testnet as `unverified/channel-guard` 0.6.0 ([publish tx `9afbbf6f…`](https://stellar.expert/explorer/testnet/tx/9afbbf6ff4d630ce6460491cc45cedefdb30494246e0c33adb2210d1adb99392)), and `stellar-registry fetch-hash unverified/channel-guard --network testnet` returns the deployed guard's hash `34140a6b…`. A verified name needs approval from the registry's governance. We have not asked yet; we would ask for the audited version.

**8. A proposal upstream to OpenZeppelin.** OpenZeppelin's `spending_limit` caps the amount, and `recipient_guard` (#1008, pre-release v0.9.0-rc.1) allows known addresses. Neither covers a recipient that does not exist yet, such as a payment channel. We plan to open a discussion in OpenZeppelin/stellar-contracts with two ideas from channel-guard: guarding a predicted contract address, and a settle check (`assert_settled`) that the account calls after the policies run. Not opened yet.

**9. Pilots through the OpenAI-style gateway.** `pnpm gateway` lets an app that uses the OpenAI SDK pay per token by changing its base URL. It was tested with the official OpenAI SDK, and on testnet on 2026-12-16 (README, "Use it in your own app"). First pilots: agent frameworks and apps that already accept an OpenAI-compatible base URL. We have not tested any framework beyond the OpenAI SDK, and we have no pilot partner yet.

**10. More providers.** [SELL-PER-TOKEN.md](SELL-PER-TOKEN.md) shows how to run the provider in front of any OpenAI-style model server. Two gaps stay open: the price per token is a constant in the code, not a setting, and our provider does not accept MPP credentials.

## Note for indexers: confirm `channel_approved`

Because of the known v6 gap (step 1), channel-guard can publish `channel_approved` for a channel that is never created. A hidden `open` with its own deposit charges the budget and publishes the event inside `__check_auth`, but the transaction never makes those calls. So do not count `channel_approved` as proof that a channel exists or that money moved. Before trusting it, check that a contract instance exists at the event's `channel` address with the expected channel code, and that the same transaction has the channel's own `open` event and the token's `transfer` to that address. `top_up_approved` needs the same check: the token's `transfer` to the channel in the same transaction.
