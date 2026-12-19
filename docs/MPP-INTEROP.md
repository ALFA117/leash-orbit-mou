# Pepe's channel with the official Stellar MPP SDK

Pepe opened a payment channel through channel-guard. The official [Stellar MPP SDK](https://github.com/stellar/stellar-mpp-sdk), unmodified, then served it, took Pepe's vouchers and closed it on-chain.

> **Testnet only. Recorded data:** one run on 2026-12-19, with an SDK commit that is not released yet. Every hash below comes from that run and was confirmed successful on Horizon testnet.

## What ran

`interop/mpp` is a package of its own, with its own lockfile. The root install does not pull in the SDK. `pnpm start` does four things:

1. **Pepe opens a guarded channel.** Pepe's smart account opens a 0.05 USDC channel to Provider A with the repo's own code (`loadAgent`, `openChannel`, `deployments/testnet.json`). It uses the voucher key channel-guard pins and a refund wait of 12 ledgers. channel-guard checks the open on-chain.
2. **The SDK serves it.** The SDK's channel server (`@stellar/mpp/channel/server`) serves one paid route for that channel, `GET /answer` on 127.0.0.1. It is set up like the SDK's `examples/channel-server.ts`: the channel, the pinned voucher key as a `G…` strkey, an in-memory store and `stellar:testnet`. It also gets the `recipient` and `currency` checks the SDK recommends. The route is served with `mppx`.
3. **The SDK pays.** The SDK's channel client (`@stellar/mpp/channel/client`) pays three answers. It signs with Pepe's pinned voucher key, and `allowedChannels` holds only this channel.
4. **The SDK closes.** Provider A closes the channel with the SDK's `closeWithLatestCommitment`. This is the SDK's operator close: it uses the latest voucher the SDK's server accepted. The contract pays Provider A what that voucher says and sends the rest back to Pepe's smart account.

| Package | Version |
|---|---|
| `@stellar/mpp` | GitHub `stellar/stellar-mpp-sdk`, branch `main` at commit [`59a6c8d9d0e46db58bc2e3cdbbd2332fbf3756b1`](https://github.com/stellar/stellar-mpp-sdk/commit/59a6c8d9d0e46db58bc2e3cdbbd2332fbf3756b1) (2026-12-02, "fix: verify ed25519 signatures with the network's rules (#97)"). Unreleased: its `package.json` still says 0.7.1. |
| `mppx` | 0.13.4, the version in the SDK's own lockfile (`viem` 2.57.3 as its peer) |
| `@stellar/stellar-sdk` | 17.4.0, the same as the repo root |
| Tools | Node v26.13.1, pnpm 12.23.0, tsx 4.23.16 |

**The SDK is not modified.** pnpm downloads the tarball for that commit and builds it with the SDK's own `prepare` script (`tsc`). `interop/mpp/pnpm-workspace.yaml` approves that build for this exact commit only. Nothing in `interop/mpp` is vendored or patched.

**Why not npm.** `@stellar/mpp` 0.7.1 on npm needs `@stellar/stellar-sdk` 15, which cannot read Protocol 30 ledger headers (testnet). The SDK's CHANGELOG lists the fix under Unreleased.

## The run, 2026-12-19 (testnet)

**Channel:** [`CADWJS4ITHBCK3BWCTFL6PWN6YDMXIHF5FLG4CQST3MGTXGXBSFPTHD6`](https://stellar.expert/explorer/testnet/contract/CADWJS4ITHBCK3BWCTFL6PWN6YDMXIHF5FLG4CQST3MGTXGXBSFPTHD6)

**Who:**
- Pepe: smart account `CAER4IQ77MFMEAFTNLNFX5T3BOSOTJWGZVUFQ5K5TN6QQVBBHHY3EYWU`, guarded by channel-guard `CCRPOTAZQCY4NLIEPEPE6EIDMZYBB6VFKPOLGPRGANDQWDXJS3TYTGZG`.
- Provider A: `GDMBJK5KH3BKN6Q2VNONMEXHOQ5E3SBY5QXNV7YW237QUF7XIPK3ITNQ`.

| Step | Transaction | What the chain shows |
|---|---|---|
| Open, through channel-guard | [`4f543596d45420a2adbd9f8b3c4d33c6a0aa1e29501ac0672a4aa3bb1b41f2b4`](https://stellar.expert/explorer/testnet/tx/4f543596d45420a2adbd9f8b3c4d33c6a0aa1e29501ac0672a4aa3bb1b41f2b4) | Ledger 6331273, 11:33:40 UTC.<br>channel-guard emits `channel_approved`: amount 500000, provider A, `spent_today` 30500000.<br>0.0500000 USDC moves from Pepe's smart account to the channel.<br>The channel emits `open`: commitment key `675af284…` (the pinned one), refund wait 12.<br>Fee 0.2676623 XLM, paid by Pepe's submitter. |
| Close, by the SDK | [`df7a9efa427f9d6094737ece2fcdeec67ad9d8f3f2e65e23b820c4fc3a26fb44`](https://stellar.expert/explorer/testnet/tx/df7a9efa427f9d6094737ece2fcdeec67ad9d8f3f2e65e23b820c4fc3a26fb44) | Ledger 6331275, 11:33:50 UTC.<br>The channel emits `withdraw` (96000 to Provider A), `close` (effective at ledger 6331275) and `refund` (404000 to Pepe's smart account).<br>The USDC transfers are 0.0096000 to Provider A and 0.0404000 back to Pepe.<br>Fee 0.0082239 XLM, paid by Provider A. |

The amounts come from Horizon's effects and from the contract events in the RPC's `getTransaction`.

**Before the server started,** `run.ts` read the channel back. It runs the channel code this repo pins (wasm `0fe19fca…`) and is funded by Pepe's smart account. It pays Provider A in USDC and takes vouchers only from the pinned key. It holds 0.05 USDC with a refund wait of 12 ledgers.

**The three answers** were paid off-chain, at 0.0032 USDC each (32 tokens at Pepe's list price). Each took 1.2 to 1.3 s from request to answer: the 402 challenge, the voucher, the SDK server's checks over RPC, and the answer.

| # | Voucher (cumulative, base units) | Receipt from the SDK's server |
|---|---|---|
| 1 | 32000 | `{"method":"stellar","reference":"21fe0f8e-734c-45d9-81a6-27f7bbbe0822","status":"success","timestamp":"2026-12-19T11:33:42.614Z"}` |
| 2 | 64000 | `{"method":"stellar","reference":"8d88071a-1c02-4d23-b65d-1be0a83f8df4","status":"success","timestamp":"2026-12-19T11:33:43.850Z"}` |
| 3 | 96000 | `{"method":"stellar","reference":"04fed5de-23be-4dc4-b8a6-a68cf2c38514","status":"success","timestamp":"2026-12-19T11:33:45.046Z"}` |

**The answers came from the mock model.** `LLM_BASE_URL` was not set, so `run.ts` used the mock; it never probes local ports for a model. Set `LLM_BASE_URL` to use the open model instead. Only the payment path matters here.

**The close used the third voucher:** 96000 base units, signature `141ebf8f…c88c906`. Before the close, `run.ts` checked that:
- our `verifyVoucher` accepts the SDK client's voucher;
- our `CommitmentSigner` gives the same signature for the same channel and amount (ed25519 is deterministic).

**After the close,** the channel had paid out exactly 0.0096 USDC and held nothing.

**The daily budget.** channel-guard counted the 0.05 deposit against Pepe's daily limit of 5 USDC. Its `channel_approved` event reports `spent_today` at 3.05 USDC after this deposit. The guard limits deposits per UTC day, so the 0.0404 that came back does not lower it.

## What it proves

- **A guarded channel is a normal channel to the SDK.** Pepe opened the channel from a smart account through a policy, and the SDK did not need to know that.
  - The SDK's server read the channel's `CommitmentKey` on-chain and compared it with the configured key.
  - It checked the recipient, the token, that no close had started, and that each voucher stays within the deposit.
  - It then accepted Pepe's vouchers.
  - The SDK's close settled the channel.
- **Same contracts.** The SDK is built for [stellar-experimental/one-way-channel](https://github.com/stellar-experimental/one-way-channel). This repo deploys that contract: @25dea1b, moved to soroban-sdk 28, wasm `0fe19fca…`. The builds are not identical: the SDK's own live test uses a build of commit `92a6c04`. The SDK pins no channel code; it reads the channel's state through its getters.
- **Same voucher bytes.** `test/mpp-commitment.test.ts` runs with `pnpm test` and needs no network.
  - It compares our `commitmentBytes()` with the SDK's `buildCommitmentMessage`, byte for byte. That function is vendored from this exact SDK commit (MIT). The test covers ten amounts up to i128::MAX, three channels, and testnet and mainnet.
  - It builds an MPP credential `{action: "voucher", amount, signature}` from our voucher, then encodes and decodes it.
  - It decodes the third credential the SDK's client sent in this run and verifies it with our code.
- **Same voucher semantics.** The SDK's client signs cumulative amounts (32000, 64000, 96000), as Pepe does. The close pays the latest one.

## Limits

- **Per request, not per token.** The MPP channel intent charges a fixed price per request, up front: here 32 tokens' worth per answer, however long the answer is. Pepe's per-token streaming is our own extension over WebSocket: it pays as tokens arrive, and when it stops paying, the provider stops. The SDK has no such mode, and this run does not use our WebSocket protocol.
- **Unreleased SDK.** The run uses an SDK commit that no release contains yet. Its CHANGELOG lists breaking changes under Unreleased, so the API may change before the next release.
  - Installing builds it from GitHub, which needs network access to GitHub.
  - pnpm also fetches the SDK's own pnpm (10.33.0) to run its `prepare` script.
- **Testnet only.** One recorded run.
- **One machine plays both sides,** as in the demo. The server listens on 127.0.0.1 only. Provider A's key is used only for the close.
- **One direction only.** Our provider does not accept MPP credentials. The reverse direction, the SDK's client paying our provider at a `GET /mpp` route, was not built.
- **Shared account.** The demo shares Pepe's account, so the balance changes `run.ts` prints may include other activity. The exact amounts are the close's effects on Horizon.

## Run it yourself

You need:
- Node 22.23.4 or later (the SDK's `engines`) and pnpm 12;
- the testnet key files at the repo root: `.env.testnet`, `.env.testnet.vouchers` and `.env.testnet.provider`;
- 0.05 USDC in Pepe's smart account and 0.05 left in its daily limit.

```bash
cd interop/mpp
pnpm install --frozen-lockfile   # builds @stellar/mpp from GitHub at the pinned commit
pnpm typecheck
pnpm start                       # sends 2 testnet transactions
```

**Options.**
- `LEASH_DATA_DIR`: where the channel and the run record go. The default is `interop/mpp/data`, never the demo's `data/`.
- `MPP_PORT`: the port to use. By default, the first free port from 9100 to 9199.
- `LLM_BASE_URL`: a model server, instead of the mock.

**If a run stops half-way,** `run.ts` gets the money out itself:
- if a voucher was accepted, it closes with the latest voucher;
- otherwise, Pepe starts the close and takes the deposit back.

If that fails too, it prints the command to run from the repo root:

```bash
LEASH_DATA_DIR=<the data dir it printed> pnpm reclaim
```

A new run refuses to start while an earlier channel still holds money. At the end, the run writes `mpp-interop-run.json` in the data dir: the hashes, the receipts, the credentials and the latest voucher. It is not committed.
