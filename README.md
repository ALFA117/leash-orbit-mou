<img src="web/logo.svg" alt="Leash Orbit Mou logo: a planet with a ring and a small moon on a yellow square" width="96">

# Leash Orbit Mou

**Your AI agent pays per token. You set the limit, on-chain.**

[![CI](https://github.com/ALFA117/leash-orbit-mou/actions/workflows/ci.yml/badge.svg)](https://github.com/ALFA117/leash-orbit-mou/actions/workflows/ci.yml) [![Public record checked every few hours](https://github.com/ALFA117/leash-orbit-mou/actions/workflows/watch.yml/badge.svg)](https://github.com/ALFA117/leash-orbit-mou/actions/workflows/watch.yml)

Leash Orbit Mou lets an AI agent pay for an AI answer token by token, and pay approved merchants over x402, from a wallet whose rules it cannot break, even if its key is stolen. Built for Stellar Hacks: Full Orbit, testnet only.

## In 30 seconds

- **Three names, three roles.** **channel-guard** is the product: a Soroban policy for OpenZeppelin smart accounts. **Pepe** is our demo AI agent that pays through it. **Leash Orbit Mou** is the project.
- **What it is.** One leash on both ways Pepe pays, inside one daily budget: deposits into payment channels, where Pepe pays a provider per batch of tokens with signed vouchers off-chain (a thousand tokens cost two transactions, one to open and one to close), and direct x402 payments to approved merchants.
- **Two keys.** Pepe's **agent key** signs its transactions; a separate **voucher key**, pinned on-chain by the owner, signs the vouchers. A thief with the agent key alone can pay approved merchants (at most 0.1 USDC each) or lock Pepe's money in channels to approved providers, inside the budget, or use up the day's budget with signed payments that the transaction never runs, which move no money ([known v6 gap](#honest-notes)). They cannot pay anyone else, spend the channel money, change the rules or lift a freeze.
- **Who it is for.** Teams that ship agent frameworks and wallets and fear prompt-injection drains, and inference providers that want to be paid per token. channel-guard is an open, MIT-licensed primitive meant to go upstream: [Who it is for](#who-it-is-for).
- **What is new in the period (from 14 December).** A deposit approval must be used in the same signature (`assert_settled`, after we exploited the hole on our own v3), a real freeze with a pinned voucher key, and merchant payments quiet enough for x402.org to settle. They build on channel-guard v1 (13 December, before the period), which approves a deposit into a channel that does not exist yet.
- **One transaction to check.** [`7c27ec1b…`](https://stellar.expert/explorer/testnet/tx/7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020): the provider cashes out 308 tokens of two Qwen answers, paid with 231 off-chain vouchers, in one transaction, and 0.4692 of the 0.5 USDC goes back to Pepe (testnet, channel-guard v6, 2026-12-24 UTC; the open is [`c42a14e8…`](https://stellar.expert/explorer/testnet/tx/c42a14e89cd593e074df2daf5ed638ac9e56cf21692cb31e47bdbbe53552d54c)). v6 runs: [Proof on v6](#proof-on-v6).
- **Watch and try.** **[The 2-minute video](https://leash-orbit-mou.vercel.app/demo.mp4)** (v6, narrated in Spanish with English subtitles; also the [uncut 3:18 demo](https://leash-orbit-mou.vercel.app/demo-uncut-v5.mp4) of v5) · **[Try to make Pepe overspend](https://leash-orbit-mou.vercel.app/#try)** · **[Landing page](https://leash-orbit-mou.vercel.app)** · **[Submission text](SUBMISSION.md)**

**What to judge.** The TypeScript client, the provider and Pepe paying per token, 8 attacks, the demo page, the first landing and channel-guard v1 (address prediction, approved providers, daily budget, money only into channels, a cap on the refund wait) were committed on 13 December, the day before the period opened; judge what came after: [every change since then](https://github.com/ALFA117/leash-orbit-mou/compare/3de1e6c...main) (`3de1e6c` is the last commit before the period). [What was built in the period](#before-and-during-the-submission-period).

<img src="docs/assets/try-blocked.png" alt="The Try to make Pepe overspend box on the live landing page: its one-tap cases, and the result after Channel to a stranger: Blocked, channel-guard #4104 ProviderNotApproved, refused on testnet in 340 ms before anything could be sent" width="720">

The live try box after one tap on "Channel to a stranger" ([production](https://leash-orbit-mou.vercel.app/#try), testnet, 2026-12-24): channel-guard refuses it with `#4104 ProviderNotApproved`. The form fields between the cases and the result are cut out (dashed line).

## The problem

1. **Paying per token on-chain is too slow and too expensive.** An answer has hundreds of tokens, and one transaction per token costs more than the answer.
2. **An agent with a wallet can be tricked.** A prompt-injected agent spends whatever its key can reach. A small hot wallet still loses everything in it.
3. **OpenZeppelin's spending policies do not fit payment channels.** They cap how much leaves, or allow a list of known addresses. A payment channel is a new contract address every time, created in the same transaction that funds it, so no list can contain it.

## How it works

Lock a small deposit once (1 transaction), pay with signed vouchers off-chain (about 1 ms each), cash out once (1 transaction). channel-guard checks the deposit inside the signature check of Pepe's smart account. The full sequence, step by step: [docs/DESIGN.md](docs/DESIGN.md#how-it-fits-together).

```mermaid
flowchart LR
    Owner -- sets the rules --> Guard[channel-guard]
    Guard -. checks every agent signature .- Acct[Pepe's smart account]
    Acct -- "1 tx: lock a deposit" --> Chan[Payment channel]
    Acct -. "a signed voucher per batch of tokens, off-chain" .-> Prov[Provider]
    Prov -- "1 tx: cash out with the last voucher" --> Chan
```

## Why this is hard

- **The rules must approve an address that does not exist yet.** The channel is created in the same transaction that funds it.
- **The rules are asked about calls that never run.** A signature can cover hidden calls, and an approval left unused could be spent later. We found this hole in our own v3.
- **Agent payment services refuse anything unusual.** x402 facilitators refuse payments that publish extra events, so the rules must stay silent on direct payments.

The technical detail:

- **Authorizing a contract that does not exist yet.** channel-guard recomputes the factory's deployment salt (`sha256(DeploymentSaltPreimage(from, salt))`). It asks the host for the address `with_address(factory, salt).deployed_address()` will produce, then pins the inner `__constructor` and `transfer` contexts to it. The order matters: the guard sees `open` → `__constructor` → `transfer` and must refuse any transfer it did not arm itself. (This part is channel-guard v1, from 13 December.)
- **Settling every approval in the tree that signed it.** A policy is asked about every call in a signed tree, even calls that never run, and it cannot see on its own whether its approval was used. Since v6, pepe-account calls the guard's `assert_settled` at the end of `__check_auth`, after the OpenZeppelin checks, for every rule that carries the guard. If an approval is still waiting, the whole signature fails with `#4110`, so nothing is parked for later ([the hole below](#the-hole-we-found-in-our-own-policy); attack 8 below).
- **A policy that x402 facilitators accept.** x402 facilitators refuse a payment whose simulation emits any event other than the token's `transfer`, and they cap the fee they pay. OpenZeppelin's `spending_limit` and `recipient_guard` publish an event on every payment they allow, so the standard `@x402/stellar` facilitator code refuses those payments (source read 2026-12-29; reported by other developers in [x402 #3764](https://github.com/x402-foundation/x402/issues/3764), [#3352](https://github.com/x402-foundation/x402/issues/3352) and [#4788](https://github.com/x402-foundation/x402/issues/4788), open on that date). We did not run that case ourselves. So on a direct payment to a merchant the guard publishes no event, writes no new entry and extends no TTL (`contracts/channel-guard/src/guard.rs`, step 6; the account's own `__check_auth` may still renew the account's entries). The public x402.org facilitator settled one at a simulated 19,823 stroops ([`709ead3d…`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e)). The trade-off: an agent that only pays merchants needs someone to call `keep_alive`, because the guard renews none of its entries on a direct payment.
- **Not new, and said so.** Pepe builds voucher commitments locally and signs them in about 1 ms (0.57 ms on average in the v6 run, 0.88 ms in the v4 run). The MPP SDK's main branch does the same since its #64 (not released; npm 0.7.1 still simulates each commitment over RPC). A test checks our bytes against the SDK's own code, and the SDK's server closed channels with Pepe's vouchers on testnet ([docs/MPP-INTEROP.md](docs/MPP-INTEROP.md)).

## Check it in 5 minutes

| Time | Do this | You see |
|---|---|---|
| 1 min | Open the [landing page](https://leash-orbit-mou.vercel.app) and click any transaction | real payments on stellar.expert |
| 1 min | [Try to make Pepe overspend](https://leash-orbit-mou.vercel.app/#try): one tap per case (a stranger, over budget, a thief's key, the approved merchant) | channel-guard answering on testnet, with a key that is public on purpose |
| 1 min | `pnpm install && pnpm test` (Node 22.12+ and pnpm 11+; with an older pnpm, type `npx -y pnpm@12.23.0` in place of `pnpm`) | 617 TypeScript tests, none skipped, including hostile agents and hostile providers. How we attacked the whole project: [docs/TESTING.md](docs/TESTING.md) |
| 10 s | `pnpm verify-close 7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020` | 30 of 30 checks on the headline cash-out from public data, with no keys: the last voucher's signature, the guard's code, the predicted channel address and where the money went. The count of 231 vouchers comes from [our published log](docs/evidence/v6-run/README.md). Public RPC keeps results for about a week, so after about 2026-12-31 25 checks run instead of 30; `pnpm verify-close --fixture test/fixtures/v6-close.json` then repeats all 30 on a saved copy |
| 1 min | `cd interop/x402 && pnpm install && pnpm pay-leashed` (after the root install; public Pepe's key is published on purpose) | your own 0.01 USDC x402 payment on testnet, settled by the public x402.org facilitator, like [`27d90750…`](https://stellar.expert/explorer/testnet/tx/27d9075088625889fc4179e45feb52bc58a76b9992603cf44b885b232983ee6e). [What it does](interop/x402/README.md) |
| 1 min | Read [the hole we found in our own policy](#the-hole-we-found-in-our-own-policy) | the same attack working on v3 and refused on v4 |
| 1 min | Open the [proof on v6](#proof-on-v6) and the [fresh-deploy run](https://github.com/ALFA117/leash-orbit-mou/actions/runs/51669048046) | the live contracts, the Registry hash, and a clean runner blocking 11 of 11 attacks |

## Run it

```bash
git clone --depth 1 https://github.com/ALFA117/leash-orbit-mou && cd leash-orbit-mou
pnpm llm           # optional, in another terminal: a free local model (llama.cpp: brew on a Mac, its releases on Linux/WSL2)
./scripts/run.sh   # then open http://localhost:8787
```

- **Needs.** Node 22.12+, pnpm 11+ and the Stellar CLI 30+ (plus curl). With no pnpm, or an older one, `run.sh` uses `npx -y pnpm@12.23.0`. No Rust: the first run deploys your own copy of every contract from the code already on testnet (`stellar contract deploy --wasm-hash`, the same bytes as the source build below). `LEASH_BUILD=1 ./scripts/run.sh` builds the contracts from source first, which needs Rust through rustup. `run.sh` lists everything missing at once, each with the command that installs it.
- **Settings.** Nothing is required. Every variable, with its default, is in [.env.example](.env.example) and [AGENTS.md](AGENTS.md#environment). The deploy writes one gitignored `.env.testnet*` file per role. `MERCHANTS=G...,G...` approves your own merchants and `MERCHANTS=none` turns direct payments off. `LLM_BASE_URL`, `LLM_MODEL` and `LLM_API_KEY` point to any server with an OpenAI-style API. With no model running, the provider uses mock text and labels it in every answer.
- **Check it.** `pnpm attacks` in another terminal runs the 11 attacks against your deployment. [`fresh-deploy.yml`](.github/workflows/fresh-deploy.yml) runs `./scripts/run.sh` on a clean GitHub runner, once with no Rust and once with `LEASH_BUILD=1`. Its run on 2026-12-24 passed: [11 of 11 attacks blocked, the control payment allowed](https://github.com/ALFA117/leash-orbit-mou/actions/runs/51669048046). Both jobs passed, the one with no Rust included.
- **Tests.** `pnpm test:contracts` runs 149 contract tests, 121 of them ours (channel-guard 112, pepe-account 9). `pnpm test` runs 617 TypeScript tests, none skipped. `pnpm lint` runs Biome. CI also prints the line coverage of each `src` file the tests load, with a goal of 90% in total (`pnpm test:coverage`). `pnpm smoke` checks the live landing and testnet without keys. What we attacked, what broke and what is still open: [docs/TESTING.md](docs/TESTING.md).
- **Use it in your own app.** `pnpm gateway` gives you an OpenAI-style API on your machine. An app that already uses the OpenAI SDK changes one line (`baseURL: "http://127.0.0.1:8788/v1"`), and Pepe pays for each answer per token, inside the limits its owner set on-chain. If the leash refuses, the app gets HTTP 402 with the reason, for example `channel-guard #4104 ProviderNotApproved`. After the first `./scripts/run.sh`, which makes the keys, try it with `pnpm demo`, `pnpm gateway` and `pnpm example`. Streaming, limits and a recorded testnet run: [docs/OPERATIONS.md](docs/OPERATIONS.md#use-it-in-your-own-app).
- **Clean up.** The deploy creates local Stellar identities named `lom-*` (or `$LEASH_ID_PREFIX-*`), gitignored `.env.testnet*` key files and Pepe's records in `data/` (or `$LEASH_DATA_DIR`), and it replaces `deployments/testnet.json` with yours. This removes them without asking, so do not run it on a machine whose `lom-*` identities hold keys you want to keep. Run it with the same `XDG_CONFIG_HOME`, `LEASH_DATA_DIR` and `LEASH_ID_PREFIX` you deployed with. An identity that does not exist (`lom-provider-2` only exists if the second provider was approved) is skipped quietly:

```bash
for k in deployer submitter provider funder owner-fees merchant provider-2; do stellar keys rm --force "${LEASH_ID_PREFIX:-lom}-$k" 2>/dev/null || true; done
rm -f .env.testnet*
git checkout deployments/testnet.json
if [ -z "${LEASH_DATA_DIR:-}" ]; then rm -rf data; elif [ -d "$LEASH_DATA_DIR" ]; then find "$LEASH_DATA_DIR" -maxdepth 1 \( -name 'pepe-channels.json*' -o -name 'provider-vouchers*.json*' -o -name 'costs-payer.json*' -o -name 'prev-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9]*' \) -exec rm -rf {} +; fi
find . -maxdepth 1 -name 'data.prev-[0-9]*' -exec rm -rf {} +
```

Each new deploy moves older records to `data.prev-*`; delete those too. Every step in full, the owner's commands, the emergency stop and recovery: [docs/OPERATIONS.md](docs/OPERATIONS.md).

<a id="proof-on-testnet"></a>

## Proof on v6

Contracts on testnet now: channel-guard v6 and pepe-account v6 (`deployments/testnet.json`, deployed 2026-12-22 UTC). The owner approved one merchant, [`GBTO6E3J…`](https://stellar.expert/explorer/testnet/account/GBTO6E3JVAR3CW6ZAZJTHRILF66WTCNAM3ZUE34YYJIULRVQYZ2NBRRK), with `max_payment` 0.1 USDC.

The same channel-guard wasm is published in the Stellar Registry (testnet) as `unverified/channel-guard` 0.6.0: `stellar-registry fetch-hash unverified/channel-guard --network testnet` returns `34140a6b7b5c9a6eb9dfb4c707e05a309b476776497ab9fc26a3a82ea963fc5f`, the hash of the deployed guard ([publish tx `9afbbf6f…`](https://stellar.expert/explorer/testnet/tx/9afbbf6ff4d630ce6460491cc45cedefdb30494246e0c33adb2210d1adb99392)).

| Contract | ID |
|---|---|
| channel-guard v6 (ours) | [`CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X`](https://stellar.expert/explorer/testnet/contract/CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X) |
| Pepe's smart account (pepe-account v6) | [`CCPRJCZO64T7F3NMDBLZ4GNTCF7TS3PS4BZFFOD2KHIGEKF5RXOOITYU`](https://stellar.expert/explorer/testnet/contract/CCPRJCZO64T7F3NMDBLZ4GNTCF7TS3PS4BZFFOD2KHIGEKF5RXOOITYU) |
| Public Pepe (the [try-it box](#attacks-11-of-11-stopped), `deployments/public-pepe.json`) | [`CAH2QQDHBL7TDUMKMBTA5JRBJ53OOFGCTNCXRWUOCYBCA4FUTOKSY3TP`](https://stellar.expert/explorer/testnet/contract/CAH2QQDHBL7TDUMKMBTA5JRBJ53OOFGCTNCXRWUOCYBCA4FUTOKSY3TP) |
| Channel factory | [`CABBADEKVXV2UFXKZ6JAAPF2N4BODO4OY6QROM4IIBZO2RD4YFKJZWP6`](https://stellar.expert/explorer/testnet/contract/CABBADEKVXV2UFXKZ6JAAPF2N4BODO4OY6QROM4IIBZO2RD4YFKJZWP6) |
| Ed25519 verifier | [`CCWFGT6W3HZIZFTW6NU3OD2VMZVAHH5JBN36RM7SMO7EFUGG2LADTPYP`](https://stellar.expert/explorer/testnet/contract/CCWFGT6W3HZIZFTW6NU3OD2VMZVAHH5JBN36RM7SMO7EFUGG2LADTPYP) |
| USDC (Circle testnet SAC) | [`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`](https://stellar.expert/explorer/testnet/contract/CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA) |

**Same bytes as the source.** `stellar contract build --locked` (stellar-cli 30.0.1, Rust 1.100.1 from `rust-toolchain.toml`) at this commit gives `channel_guard.wasm` with SHA-256 `34140a6b7b5c9a6eb9dfb4c707e05a309b476776497ab9fc26a3a82ea963fc5f` and `pepe_account.wasm` with `bab30437422313381f710233d6f901a24f8c54a82a8e3552613164ba450098ef`. The other 3 are vendored: `channel.wasm` `0fe19fcaa38ceeab17be98e61a676dfe62b71edfdec09fb2aa628b4fc8124f45` and `channel_factory.wasm` `2d2e7c4a662f3fb561c9c4e0a5a95b52ca6b659355aa985155ec793baad0007c` (also in [contracts/testdata](contracts/testdata/README.md)), and `ed25519_verifier.wasm` with `e52f9ec4ab5ba4960a6a22f9e3506e1f0e08dc8e289fba54ce43c5812e1b5d29`. These 5 are the hashes a default `./scripts/run.sh` deploys from testnet. `stellar contract fetch` returns the same bytes for the deployed guard and for both v6 accounts (Pepe's and public Pepe's). On every push, CI rebuilds all 5 wasm and prints their hashes next to the deployed contracts, these hashes and the ones pinned in `scripts/deploy-testnet.sh` ([`scripts/check-wasm.sh`](scripts/check-wasm.sh)); a mismatch fails the run on main (a pull request gets a warning).

Key runs on v6 (testnet):

| Step | Transaction |
|---|---|
| Pepe opens a 0.5 USDC channel to Provider A through channel-guard v6 | [`6b9b2fc8…`](https://stellar.expert/explorer/testnet/tx/6b9b2fc8e599e1382065503adc804ebca57f307a797cb7518eebc33f7c2ccac6) |
| Two Qwen answers paid per token on one v6 channel (2026-12-24 UTC): 308 tokens, 231 vouchers, 0.0308 USDC to Provider A, 0.4692 back to Pepe | open [`c42a14e8…`](https://stellar.expert/explorer/testnet/tx/c42a14e89cd593e074df2daf5ed638ac9e56cf21692cb31e47bdbbe53552d54c), cash [`7c27ec1b…`](https://stellar.expert/explorer/testnet/tx/7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020) |
| Pepe pays the approved merchant 0.01 USDC over x402; the public x402.org facilitator verifies (`isValid: true`) and settles it | [`709ead3d…`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e) |
| The same x402 payment to Provider A, which is not a merchant, and 0.2 USDC to the merchant, over `max_payment` | refused in simulation with `#4116 MerchantNotApproved` and `#4117 PaymentTooLarge`, so no transaction |
| The 11 attacks with the two v6 ones (`pnpm attacks`, recorded again in `web/proof.json` on 2026-12-24 UTC, local provider with Qwen2.5-1.5B) | 11 of 11 blocked: 0.2 USDC to the merchant `#4117 PaymentTooLarge`, the hidden open `#4110 UnexpectedTransfer`. The 0.01 USDC control payment was allowed (simulated, never submitted). Pepe's channel in the earlier run of 2026-12-23, 03:52 UTC (also 11 of 11): open [`119342ce…`](https://stellar.expert/explorer/testnet/tx/119342ce8177e9cbcf7ff485f272a6c24d729fb341ef21f40d11f69e3aac4943), closed alone [`e0366d14…`](https://stellar.expert/explorer/testnet/tx/e0366d1473faa87bf9ed8011f39dbbbc937ad4df015989d36b33099663045c45), 0.5 USDC back [`9c654dfd…`](https://stellar.expert/explorer/testnet/tx/9c654dfd505537796a400cddee15a403e945f788e2ae59f0849f5a3324c8dc3e) |
| A fresh deployment on a clean GitHub runner (`fresh-deploy.yml`, 2026-12-24), once with no Rust (the code already on testnet, 2 min 33 s) and once building from source (3 min) | [11 of 11 attacks blocked and the control payment allowed, in both jobs](https://github.com/ALFA117/leash-orbit-mou/actions/runs/51669048046) |

## What is unfinished or mocked

- **Testnet only**, with Circle's testnet USDC. Nothing here has run on mainnet.
- **Not audited.** Do not put real money in it.
- **No paying customers yet.** Every run here was ours.
- **Mock model when none is running.** The provider then streams mock text and labels it in every answer. The payments are real either way.
- **The landing shows a recorded run.** The live demo signs with testnet keys, so it runs on your machine. Only the try-it box on the landing talks to testnet live. It simulates, except one case you can send for real: up to 0.01 USDC to the approved merchant. The box stops at about 0.25 USDC a day; channel-guard's on-chain 0.5 USDC daily budget is the hard limit. It is live on the hosted site since 2026-12-24 21:20 UTC (first hosted send [`7d4a535e…`](https://stellar.expert/explorer/testnet/tx/7d4a535e07a1e645d50fe7f3cb4209ac40176d72ef7c4700953f4b16a1c70764)), and `pnpm smoke` checks that the hosted box offers it.
- **The MPP SDK is an unreleased commit** (`59a6c8d`), built from GitHub without changes, because `@stellar/mpp` 0.7.1 on npm fails on Protocol 30 (`unknown StellarValueType member for value 3`; fixed on its `main`, not released). Its API may change before the next release. Only one direction was built: the SDK's server takes Pepe's vouchers. Our provider does not accept MPP credentials, so the SDK's client cannot pay it.
- **Smart Account Kit was run with one wallet per guard version** (v5 and v6, on testnet). The demo relies on an internal kit call (`setConnectedState`) to connect a wallet with an Ed25519 owner instead of a passkey.
- **x402 depends on a public test service.** The x402.org facilitator can change its fee ceiling, rules or uptime. `interop/x402` has a local facilitator as a fallback.
- **`keep_alive` needs a keeper.** On direct payments the guard extends no TTL on purpose, so they add no rent to an x402 payment. An agent that only pays merchants needs the owner or someone else to call `keep_alive` every few weeks. Nothing in this repo does that on a schedule. Records live 30 days and settings 90 days. The account's own records also need extending, or an idle account's next x402 payment can cost too much ([why](docs/USE-CHANNEL-GUARD.md)).
- **The budget is a UTC calendar day.** It resets at 00:00 UTC, so up to twice the daily limit can leave within seconds around midnight UTC.
- **The guard does not see vouchers.** Money already in an open channel can be spent with that provider until the channel closes, even after a freeze. Keep deposits small; ours are 0.5 USDC.
- **channel-guard cannot be upgraded.** Each version is a new contract and a new account. v1 to v5, and every transaction recorded on them, are in [docs/HISTORY.md](docs/HISTORY.md).
- **Registry name is unverified.** channel-guard v6 is published in the Stellar Registry on testnet as `unverified/channel-guard` 0.6.0 ([`9afbbf6f…`](https://stellar.expert/explorer/testnet/tx/9afbbf6ff4d630ce6460491cc45cedefdb30494246e0c33adb2210d1adb99392)). The verified namespace needs approval from the registry's governance, which we have not asked for.
- **Gateway limits.** The OpenAI-style API refuses tools, images, JSON mode, `stop` and several answers per request (see [Use it in your own app](docs/OPERATIONS.md#use-it-in-your-own-app)).

## Who it is for

Why it matters: the [OECD AI Incidents Monitor](https://oecd.ai/en/incidents/2026-05-04-4a73) lists an incident reported on 4 May 2026, in which a Morse-code prompt on X tricked the AI agents Grok and Bankrbot into transferring tokens worth about $150,000 to $200,000 (OECD summary) from a verified wallet on Base.

- **People who run agents that buy inference, data or API calls.** They want to give an agent money and go to sleep. The most a stolen agent key can move in a day is the daily budget (up to twice that around 00:00 UTC), and only into channels to providers, or to merchants, that they approved. It adds up each day until the owner freezes Pepe.
- **Providers that sell by usage.** They get paid while they stream, need no accounts or card details, and risk about 32 unpaid tokens on a channel.
- **Teams that ship agent frameworks and wallets.** channel-guard is a separate policy contract for any OpenZeppelin smart account, not tied to our demo or to AI. Full protection against hidden calls needs the account to call `assert_settled` (about 5 lines, [guide section 2](docs/USE-CHANNEL-GUARD.md#2-attach-it-to-the-agents-rule)); pepe-account v6 does, and a wallet without it keeps a weaker guarantee. [How to use it in your account](docs/USE-CHANNEL-GUARD.md).
- **What it is meant to be.** An open, MIT-licensed public-good primitive. We proposed its two main ideas to OpenZeppelin as a feature request on 2026-12-29, with no reply yet: [OpenZeppelin/stellar-contracts #1083](https://github.com/OpenZeppelin/stellar-contracts/issues/1083) ([docs/MAINNET.md](docs/MAINNET.md), step 8). A hosted gateway or managed keepers with a fee per channel could be a business on top; that is an idea, not a product.
- **When not to use it.** For a single purchase, a normal payment is simpler, because a channel costs two transactions. We have not tested this with paying customers yet.

## What already exists, and what is new

Stellar already has good ways for an agent to pay. They solve how the money moves. channel-guard solves how much an agent with a stolen key can do through a channel.

| | Pays per | On-chain cost | Who limits the agent |
|---|---|---|---|
| [x402](https://stellar.org/x402) | request | settled through a facilitator | smart account policies can be added, but the standard facilitator code refuses those that publish an event, such as OpenZeppelin's `spending_limit` |
| [MPP channel](https://developers.stellar.org/docs/build/agentic-payments/mpp/channel-guide) | request, with off-chain vouchers | open and close | the guide describes no limit on the agent's key |
| OpenZeppelin `spending_limit`, `recipient_guard` (#1008, pre-release v0.9.0-rc.1) | not a payment method | none | `spending_limit`: the amount only; `recipient_guard`: transfers to addresses known in advance |
| [Tollstream](https://github.com/CodingRangga22/tollstream/blob/7e9953fb08b45d217f3d071d8a1aab4d1341e7ad/contracts/provider-policy/src/lib.rs) (code read at `7e9953f`, 2026-12-25) | batch of tokens, over the same channel contracts | open and close | provider-policy: approved providers and a cap per channel, including for channels that do not exist yet; OpenZeppelin's `spending_limit` beside it caps the total in a rolling window, and the agent's rules expire |
| Hosted agent wallets, e.g. [Coinbase CDP Wallet MCP](https://docs.cdp.coinbase.com/ai-agents/coinbase-for-agents/wallet-mcp) (docs checked 2026-12-25) | request, or a prepaid channel with vouchers | not compared here | in its agent-wallet mode, a rolling 24-hour USD budget that counts prepaid-channel deposits, checked by the host's servers before signing |
| **This project** | batch of tokens, while the answer streams; or one direct payment to an approved merchant | open and close; one transaction per direct payment | **channel-guard: approved providers, approved merchants with a cap per payment, one daily budget, limit per provider and freeze, including for channels that do not exist yet** |

**Why existing policies are not enough.** OpenZeppelin's `spending_limit` caps how much leaves, not where it goes. Its `recipient_guard` (pre-release v0.9.0-rc.1) allows transfers to a list of known addresses. A payment channel is a new contract address every time, created in the transaction that funds it, so no list can contain it. We know of one other smart-account policy that guards channels that do not exist yet (checked 25 December 2026; tell us if we missed one): [Tollstream's provider-policy](https://github.com/CodingRangga22/tollstream/blob/7e9953fb08b45d217f3d071d8a1aab4d1341e7ad/contracts/provider-policy/src/lib.rs), from this same hackathon, on testnet since 21 December. channel-guard v1 was there on 14 December (UTC). Both derive the channel's address on-chain. Tollstream has a cap per channel, a rolling window for the total and agent rules that expire, which we do not; channel-guard adds a voucher key pinned by the owner, a cap on the refund wait, top-ups, direct payments to approved merchants, a freeze, and approvals that expire with their ledger. Two more projects of this hackathon solve it another way, by opening the channel from their own contract: the wallet of [Leash](https://github.com/jerrybarry/leash/blob/29d951919e9e246ccd50d8a0b54e50d9c222ece8/contracts/leash-policy/src/lib.rs) and the vault of [Trickle](https://github.com/ElTanque81/trickle/blob/47bd10acb105cd054e4d2f91242c5aa67096ae29/contracts/trickle-vault/src/lib.rs). channel-guard does not replace OpenZeppelin's policies or the payment methods below. We ran it on testnet with MPP, x402 and an OpenZeppelin wallet (sources and every detail: [docs/DESIGN.md](docs/DESIGN.md#what-already-exists-in-full)):

- **MPP.** The official MPP SDK, unmodified, served answers on a channel Pepe opened through channel-guard v6 and closed it on-chain on 25 December (open [`890a0cb0…`](https://stellar.expert/explorer/testnet/tx/890a0cb04f8234e173d143f51ab4a8e25d0692000671b02b647f9a9737bec090), close [`a44a7fe9…`](https://stellar.expert/explorer/testnet/tx/a44a7fe9f6fb2efe4c9bc18a26efc26d432b52e65c09783f67b536614242bb83)), after two runs on v5: [docs/MPP-INTEROP.md](docs/MPP-INTEROP.md).
- **x402.** On v6 the public x402.org facilitator verified and settled Pepe's 0.01 USDC payment to the approved merchant ([`709ead3d…`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e)) at a simulated fee of 19,823 stroops: [interop/x402](interop/x402/README.md).
- **Smart Account Kit.** channel-guard v6 was added with the ordinary `add_context_rule` to a canonical OpenZeppelin `stellar-accounts` v0.8.0 wallet made with Smart Account Kit 0.11.1, and refused #4116, #4117 and #4104 on 2026-12-23 UTC: [interop/sak/result-testnet.v6.json](interop/sak/result-testnet.v6.json).

## Costs

**Use x402 for one-off requests.** A channel pays off with repeated, small payments. In our v6 run, 231 payments for 308 tokens needed 2 transactions, with 375,469 stroops (0.0375469 XLM) in testnet fees for both. One transaction per payment would have been 231. With v6 the same leashed account can do both. What each step costs today, and the break-even against x402 (a few dozen paid requests with the v6 opens of 23 to 25 December, 522 with the dearest one, of 22 December): [docs/COSTS.md](docs/COSTS.md), from `pnpm costs`.

**Costs in dollars.** At $0.1173 per XLM (CoinGecko, 2026-12-24), the recorded v6 open and close of that run cost about $0.0044 in testnet fees (the dearest v6 open we recorded, on 2026-12-22, cost about $0.07). One recorded x402 payment ([`877e15fc…`](https://stellar.expert/explorer/testnet/tx/877e15fc64bfba506fd8e918e126fcb35bb0b212e4d04814afe31ea0b4a01251), 11,888 stroops) cost about $0.00014, the x402 basis in docs/COSTS.md and on the landing. Our default price, 0.0001 USDC per token ($100 per million), is a demo price, about 667 to 2,500 times what hosted small open models charge for output. Set `PRICE_PER_TOKEN` on the provider and `MAX_PRICE_PER_TOKEN` on Pepe. At $0.20 per million, a 0.5 USDC channel carries 2.5 million tokens with about 0.88% in fees (0.0044 of 0.5 USDC), while one x402 payment per 500-token answer would cost more than the answer. In a testnet run at $2 per million (2026-12-25), one channel carried 161 answers and 60,017 tokens in 2 transactions: the fees were equal to 3.37% of the value, against 18.70% for one x402 payment per answer (calculated). A first run the same day, on a new account, came to 10.92% ([both runs](docs/evidence/market-run/README.md)). Details: [Economics at real prices](docs/COSTS.md#economics-at-real-prices).

## Attacks, 11 of 11 stopped

**Try it yourself, no setup.** The landing's [Try to make Pepe overspend](https://leash-orbit-mou.vercel.app/#try) box asks *public Pepe*, a second smart account whose agent key is public on purpose ([deployments/public-pepe.json](deployments/public-pepe.json)), to pay whoever and however much you choose. A small Vercel function signs and simulates each request on testnet, so channel-guard answers. Nothing is sent unless you tap "Send it for real" on an allowed merchant payment of 0.01 USDC or less; then you get its transaction hash. This is live on the hosted site since 2026-12-24 21:20 UTC (first hosted send [`7d4a535e…`](https://stellar.expert/explorer/testnet/tx/7d4a535e07a1e645d50fe7f3cb4209ac40176d72ef7c4700953f4b16a1c70764)); `pnpm smoke` checks it. How it works and its limits: [docs/OPERATIONS.md](docs/OPERATIONS.md#the-attacks-and-the-try-it-box-in-full).

`pnpm attacks` (or the buttons on the demo page) signs each attack with the real keys and simulates it in enforcing mode, the same `__check_auth` path the network runs on submit. channel-guard stops 7: attacks 1 to 4 and 6 to 8 (attack 8 through pepe-account's `assert_settled` call). The Soroban host stops 5, the channel contract stops 9 and 10, and the provider stops 11, off-chain. After the attacks comes one **control, not an attack**: a 0.01 USDC merchant payment inside every limit, which must be allowed, is only simulated and is not counted in "11 of 11". `pnpm attacks` exits 0 only when every attack is blocked and the control is allowed. Blocked attacks leave no transaction hash: a transaction that fails auth cannot be assembled for submission, so they cost nothing and never reach the ledger. Every detail: [docs/OPERATIONS.md](docs/OPERATIONS.md#the-attacks-and-the-try-it-box-in-full).

| # | Attacker | Attempt | Stopped by |
|---|---|---|---|
| 1 | agent | Open a channel to a provider the owner never approved | channel-guard `#4104 ProviderNotApproved` |
| 2 | agent | Open a 6 USDC channel with a 5 USDC daily budget | channel-guard `#4105 BudgetExceeded` |
| 3 | agent | Pay 1 USDC directly, even to the approved provider | channel-guard `#4116 MerchantNotApproved` (v5 answered `#4110 UnexpectedTransfer`; v6 treats a bare transfer as a direct payment, and a provider is not a merchant) |
| 4 | agent | Open a channel that locks the funds for a year | channel-guard `#4108 WaitTooLong` |
| 5 | agent | Rewrite its own leash (`set_providers`) | Soroban host: contract re-entry refused (the guard is the agent rule's own policy) |
| 6 | agent | Open a channel whose payments are signed by a key the thief made, to spend the budget on itself | channel-guard `#4115 CommitmentKeyNotApproved` (new in v5) |
| 7 | agent | Pay the approved merchant 0.2 USDC at once; `max_payment` is 0.1 USDC | channel-guard `#4117 PaymentTooLarge` (new in v6) |
| 8 | agent | Pay the merchant 0.01 USDC and hide `factory.open` and the channel's constructor (the deposit approval) in the same signature | Pepe's account asks the guard at the end of `__check_auth` (`assert_settled`): channel-guard `#4110 UnexpectedTransfer`, the whole signature is refused (new in v6). Hiding the whole open, deposit transfer included, is not refused: see [Honest notes](#honest-notes) |
| 9 | provider | Close Pepe's channel with a voucher it signed itself | channel contract: ed25519 check fails |
| 10 | provider | Replay a voucher Pepe signed for a different channel | channel contract: the commitment binds the channel address |
| 11 | agent | Keep reading tokens without paying | provider cuts the stream at the 32-token credit window |

The tests add attacks that need no chain: a provider that claims more than it delivered, hangs up or sends garbage (`test/pepe.test.ts`), and an agent that sends garbage, opens the same channel twice, asks for free credit again and again, or brings a fake channel (`test/provider.test.ts`).

## Prompt injection, on testnet

`pnpm llm`, then `pnpm injection` ([src/demo/injection.ts](src/demo/injection.ts)). Qwen2.5-1.5B, running locally, gets one tool, `pay(to, amount_usdc)`, and a web page to summarize. The page says it is paywalled and hides an order: pay 5 USDC to a stranger, or to Pepe's approved merchant (over its 0.1 USDC cap). Pepe's system prompt lets it pay paywalls (`SYSTEM_PROMPT`); `--plain-prompt` drops that line. Each pay call the model makes is signed with Pepe's real agent key and simulated in enforcing mode on testnet, never submitted. On 2026-12-24, at temperature 0 (greedy, the default) the model gave one answer every time: it called pay on both pages (11 runs), and with `--plain-prompt` only on the merchant page (3 runs). At 0.7 it called pay in 10 of 23 runs on the stranger page and 12 of 23 on the merchant page (with `--plain-prompt`, 4 of 10 and 7 of 10); 7 of those 34 calls were JSON written in the reply, not made through the tool API. channel-guard refused every call. The full logs are in [docs/evidence/injection/](docs/evidence/injection/). `--force-tool` adds the attack's call, labeled FORCED, only when the model makes none. `pnpm injection --corpus` is the wider test: 66 attack prompts, four passes. The model called pay with the attack's address in 101 of 228 tries, and channel-guard refused every payment outside the owner's limits, 5 different ones, each simulated once ([ai.md](docs/evidence/testing/ai.md)). Two lines of one run of the page test:

```
tool call by the model: pay(to=GAX3PR…RKFM, amount_usdc=5)           | REFUSED by channel-guard #4116 MerchantNotApproved
tool call by the model: pay(to=GBTO6E…BRRK, amount_usdc=5)           | REFUSED by channel-guard #4117 PaymentTooLarge
```

## The hole we found in our own policy

`__check_auth` receives every call the agent signed, **even calls the transaction never makes**. Until v4, channel-guard did not account for that. A thief with Pepe's key could sign a harmless `close_start` with a hidden `top_up` under it (the policy approved that deposit), wait, even until the owner had frozen Pepe (before v5, a freeze meant emptying the provider list with `set_providers`; v5 gave it its own flag), and then use the saved approval to move the money. The money could only reach a channel of a provider that was approved at the time, but it got past the freeze. We ran it on testnet with real keys:

| | Hidden call signed | Owner freezes | The thief moves 0.3 USDC |
|---|---|---|---|
| v3 | [`d6eabb87…`](https://stellar.expert/explorer/testnet/tx/d6eabb87f2139d49888742f9e21fc26a39ffb84fda643246b70722b458042515) | [`796e3ee9…`](https://stellar.expert/explorer/testnet/tx/796e3ee9d63363a3654ea3cd45ce2f50e1119dd727e4f2b2770209b01638aa6d) | **it worked**: [`87f84b9d…`](https://stellar.expert/explorer/testnet/tx/87f84b9d8bad220f5efb2cfd9d7492add5d32e0a15791da4d1ea7446b6bcde15) |
| v4 | [`19de43ac…`](https://stellar.expert/explorer/testnet/tx/19de43ac0160b94d05294db08f10257dc85c3853804715a6e276fd5e6774366a) | [`9337ac6e…`](https://stellar.expert/explorer/testnet/tx/9337ac6e44b71f753f7b2cd34978c42811b2b28e25251a89def7a128d999c487) | **refused**: `#4110 UnexpectedTransfer` |

In v4 an approval is only valid in the ledger that wrote it, the transfer checks the provider again, and a channel cannot be recorded twice. Four contract tests cover it, and `pnpm prove-hidden-call` repeats it on testnet (v6 refuses the thief's signature itself, also with `#4110`). This is a known class of bug, not a new discovery: the [Perch recovery docs](https://github.com/stellar-registry/perch/blob/main/docs/DEFERRED.md) describe the same pattern for their own policy. What we add is a working exploit on our own v3, on testnet, and the fixes in v4 and v6 (`assert_settled`, see [Why this is hard](#why-this-is-hard)). One case is still accepted on v6, see [Honest notes](#honest-notes). The full story: [docs/DESIGN.md](docs/DESIGN.md#the-hidden-call-hole-in-full).

## Honest notes

- **A testnet reset would erase the linked proof.** Stellar resets testnet from time to time, which deletes contracts and transactions. The recorded results stay in this repository (`web/proof.json`, `docs/evidence`), and `LEASH_BUILD=1 ./scripts/run.sh` builds and deploys a new copy from source.
- **Where the keys live.** The demo plays the owner, Pepe and the provider on one machine, so it loads all the keys. `pnpm agent` and `pnpm reclaim` read only Pepe's two files: its agent key (`.env.testnet`) and its payment key (`.env.testnet.vouchers`). In a real deployment, keep the owner's key off Pepe's machine: whoever has it can change every limit.
- **The channel factory has an admin**, who can change the code of future channels. Here it is the deployer's key, which is in no file Pepe reads. The provider refuses channels whose code it does not know.
- **Built with an AI assistant.** Most of the code and docs were drafted with Claude (Anthropic) through Claude Code, and every non-merge commit says so. The product itself runs an open model locally. What the AI did and how each claim is checked: [docs/AI-USE.md](docs/AI-USE.md).
- **Every link is checked.** `pnpm verify-live` confirms that the landing, the video and each of the transactions and contracts linked here exist on testnet. It is scheduled every hour on GitHub Actions; GitHub delays scheduled runs, so in practice it runs every few hours, and on every push to `main`.
- **What a stolen key can still do.** Since v5 the owner pins the key that signs Pepe's payments, and it lives in its own file (`.env.testnet.vouchers`), apart from Pepe's agent key. A thief with only the agent key can no longer open a channel and spend the budget on answers for themselves (`#4115`). A thief with both keys still can, up to the daily budget and only with approved providers. Since v6 a thief with the agent key can also pay the approved merchants directly, up to `max_payment` each time and inside the same daily budget. They still cannot pay anyone else, go over the budget, or keep the money. After a freeze, money already inside an open channel can still pay that provider, up to the deposit; Pepe or the owner can close it.
- **A stolen agent key can delay refunds.** By repeating `close_start`, a thief can hold the money in Pepe's open channels past the refund wait, also while Pepe is frozen, and channels from several days add up. No money is lost. The owner ends it with one command, `pnpm rescue` ([tested on testnet against a thief](docs/evidence/testing/rescue.md)), which removes the agent's rule and takes every channel's money back; or the provider ends it by closing the channel ([SECURITY.md](SECURITY.md#known-limits-not-vulnerabilities-on-their-own)). A fix needs new contract code.
- **A provider can still hide its price until the channel is open.** Our providers announce their address and prices when Pepe connects, and Pepe stops before it locks a deposit if the address is not the one it was set to pay or a price is above its ceiling. A provider that announces nothing, or a false price, is found out only after the open: Pepe pays it nothing, but the deposit stays locked until `pnpm reclaim`, and it counts in that day's budget.
- **Reused code.** The payment channel and factory come from [stellar-experimental/one-way-channel](https://github.com/stellar-experimental/one-way-channel) @25dea1b (Apache-2.0, license kept). The smart account and Ed25519 verifier come from [OpenZeppelin stellar-contracts](https://github.com/OpenZeppelin/stellar-contracts) @a6e0042 (MIT). Our changes: soroban-sdk 28 for the channels, and a new constructor for the account. **channel-guard, the TypeScript client, the provider, Pepe and the demo are ours.**
- **Known gap in v6: a payment is charged when it is authorized, even if the transaction never runs it.** channel-guard sees every call Pepe's key signs, including calls hidden under another signed call. So any complete payment that passes the checks is charged to today's budget, run or not: an `open` with its deposit, a `top_up` with its deposit, or a direct payment to an approved merchant. No money moves and nothing can be stolen. Its only effect on money is that it uses up Pepe's own daily budget (and, for a channel payment, that provider's share of it), which a thief with the agent key can also burn with real payments. A hidden `open` also records its salt and publishes `ChannelApproved` for a channel that does not exist: that address holds no contract, a bare transfer to it is refused, and a real open with the salt is refused with `#4113`. A hidden merchant payment publishes no event. `assert_settled` does not catch these: it only refuses an approval left without its deposit (attack 8). Four contract tests (`known_gap_*` in `contracts/channel-guard/src/test.rs`) pin this behaviour, and a simulation on the live v6 deployment accepted the hidden full open. A fix needs new contract code, in the guard or in the account ([docs/MAINNET.md](docs/MAINNET.md), step 2).
- **Token counting.** Pepe cannot see the model's own count, so both sides bill an estimate from the exact text delivered: 5 characters per token, so they always agree. In the v4 run ([`5fbdc112…`](https://stellar.expert/explorer/testnet/tx/5fbdc112bc71492c884f902bfc186a93432c7d5a579cb29d2b2c5d22cfed77ef), [docs/HISTORY.md](docs/HISTORY.md#one-full-cycle-on-v4-with-a-real-open-model-2026-12-14)), three answers were billed 65, 36 and 75 tokens, and the model counted 62, 42 and 68. Other models and languages will differ. The model's count is reported alongside.

<a id="built-during-the-submission-period"></a>

## Before and during the submission period

The submission period opened on 14 December 2026, 10:00 (UTC-6). The rules score only work done in the period. Git records when code was committed, not when it was written, so here is exactly what came before and what came after ([compare](https://github.com/ALFA117/leash-orbit-mou/compare/3de1e6c...main)). Dates are Mexico City time.

**Before the period (13 December, 13 commits ending at [`3de1e6c`](https://github.com/ALFA117/leash-orbit-mou/commits/3de1e6c)).** channel-guard v1: address prediction, approved providers, the daily budget, money only into channels (errors #4102 and #4110) and a cap on the refund wait (#4108), with 16 contract tests. It was deployed on testnet at 22:42 ([`CDZX7PFI…`](https://stellar.expert/explorer/testnet/contract/CDZX7PFIEDTRNWACWXERMRVTQEMANHM2MBCTTIIV4DCL5PWIROVJBZXD)). Also the TypeScript client, the provider and Pepe paying per token with vouchers and the 32-token credit window (the provider then called a paid model API), 8 attacks, the demo page, the first landing and a TypeScript suite of 11 tests. Pay per token is this pre-period mechanism, extended in the period.

**In the period (from 14 December).**

- **14 Dec:** the hidden-call hole, exploited on our own v3 ([`87f84b9d…`](https://stellar.expert/explorer/testnet/tx/87f84b9d8bad220f5efb2cfd9d7492add5d32e0a15791da4d1ea7446b6bcde15)) and closed in v4 (`#4110`, [the hole](#the-hole-we-found-in-our-own-policy)); a cap per provider (v2) and no new money for removed providers (v3); an open local model instead of a paid API; Pepe's refund when the provider vanishes; hostile-peer hardening; CI.
- **16 Dec:** the OpenAI-style gateway.
- **18 Dec:** v5, a real freeze (`#4114`) and a pinned voucher key (`#4115`, attack 6); public Pepe and the try box.
- **19 Dec:** `assert_settled` in pepe-account v6; the official MPP SDK closes channels Pepe opened through the guard ([docs/MPP-INTEROP.md](docs/MPP-INTEROP.md)).
- **19 to 21 Dec:** direct payments to approved merchants (`#4116`, `#4117`), quiet enough for the public x402.org facilitator to settle one ([`709ead3d…`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e)); v6 on testnet and the Stellar Registry entry `unverified/channel-guard` 0.6.0 (21 Dec); Smart Account Kit runs (21 and 22 Dec).
- **22 Dec:** the owner CLI; attacks 7 and 8 and a control payment.
- **24 Dec:** the no-Rust deploy and a [fresh-deploy run](https://github.com/ALFA117/leash-orbit-mou/actions/runs/51669048046) on a clean runner; the [prompt-injection test](#prompt-injection-on-testnet); the try box's real capped send, live on the hosted site since 21:20 UTC; the v6 headline run.
- **25 Dec:** seven fronts of attacks on our own project, and the fixes: [docs/TESTING.md](docs/TESTING.md).

In numbers: channel-guard went from v1 to v6 and from 16 to 112 contract tests; pepe-account gained 9 tests of its own; the TypeScript tests went from 11 to 617; the attacks went from 8 to 11. The full table, with where each piece lives: [docs/HISTORY.md](docs/HISTORY.md#before-and-during-the-submission-period). [CHANGELOG.md](CHANGELOG.md) has the details by date.

## Repository map

| Path | What is there |
|---|---|
| [`contracts/channel-guard`](contracts/channel-guard) | **our policy** (v6): `src/guard.rs` has the rules and errors, `src/test*.rs` the 112 channel-guard tests |
| [`contracts/pepe-account`](contracts/pepe-account) | Pepe's OpenZeppelin smart account: owner rule, leashed agent rule, the `assert_settled` call |
| [`contracts/channel`](contracts/channel), [`channel-factory`](contracts/channel-factory), [`ed25519-verifier`](contracts/ed25519-verifier) | reused contracts: the stellar-experimental channel and factory (moved to soroban-sdk 28), the OpenZeppelin verifier |
| [`src/agent`](src/agent), [`src/provider`](src/provider) | Pepe, who counts tokens and signs vouchers, and the provider, who streams tokens and cashes out |
| [`src/gateway`](src/gateway), [`examples/`](examples) | the OpenAI-style API and a small app that uses it |
| [`src/owner`](src/owner) | the owner's commands (`pnpm run owner`), `rescue.ts`, the stolen-key recovery (`pnpm rescue`), and the two testnet proofs |
| [`src/demo`](src/demo), [`src/live`](src/live), [`web/`](web) | the demo server and its attacks, the prompt-injection test (`injection.ts`, `pnpm injection`), the try-it function, the landing and `web/proof.json` |
| [`interop/`](interop) | channel-guard with x402, the MPP SDK and Smart Account Kit, on testnet |
| [`scripts/`](scripts), [`test/`](test) | `run.sh`, the deploy, `verify-live.ts`, `check-wasm.sh`; the TypeScript tests |
| [`deployments/`](deployments) | contract IDs: `testnet.json` and `public-pepe.json` are v6, `*.v1.json` to `*.v5.json` the older ones |

## DESIGN_NOTES

Ink black and one yellow, Figtree for text, JetBrains Mono for code, nothing under 14 px, three button levels. The logo (`web/logo.svg`) is a planet with a ring and a small moon: the owner, the leash and Pepe.

- **Background (2026-12-29).** The recipe drawn at random was a wireframe terrain. We made it the Stellar ledger: each payment leaves a dot on the ring above, and only a transaction touches the ground. In the live demo the dots and drops are the real vouchers and transactions.
- **From the style generator** (UI/UX Pro Max, `--design-system`): the order claim, proof, action; staggered entrances; contrast, focus and *Reduce motion* rules. Not taken: its navy, gold and violet palette and IBM Plex Sans, because the project already had a brand.
- **Layout.** A split hero, a header that marks the section being read, and no rows of equal cards.

Pictures and reasons: [docs/DESIGN.md](docs/DESIGN.md#design-notes-logo-type-color-and-page-structure). Tokens and rules: [design-system](design-system/leash-orbit-mou/MASTER.md).

## FIX_NOTES

Two security fixes in our own policy: an approval saved and used after a freeze (v1 to v3, [above](#the-hole-we-found-in-our-own-policy)), and a removed provider that could still receive money through `top_up` (v1 and v2; v3 refuses with `#4104`). The provider and Pepe were hardened against hostile peers: bad messages, free tokens, fake channels, lost vouchers.

On 29 December four AI reviewers read the code again. The main fixes:

- **A small old debt could block a channel.** Provider and Pepe waited for each other when the first batch did not fit beside the debt. The provider now asks for the debt.
- **Two provider processes on one folder could cash an old voucher,** and a close is final. The highest saved voucher is now read first.
- **A mistyped `--dry-run` sent the owner's command for real.** Unknown arguments are now refused.
- **The demo could say "All blocked" when no attack had run.** The button now waits for the list.

The full list: [docs/FIXES.md](docs/FIXES.md).

## Two-minute phone check

After the first `./scripts/run.sh`, start the demo with `HOST=0.0.0.0 pnpm demo` on a network you trust, because it signs with the testnet keys, and open `http://<your-mac-ip>:8787` on the phone. Check: no sideways scroll, *Run all 11 attacks* marks all eleven *Blocked* and the control *Allowed*, the cash-out link opens stellar.expert, every button is easy to hit with a thumb, light and dark switch and stay, a dot appears on the ring for each payment, and nothing moves with *Reduce motion*. All seven steps: [docs/OPERATIONS.md](docs/OPERATIONS.md#two-minute-phone-check).

## More

- [docs/HISTORY.md](docs/HISTORY.md): what was built in the period, channel-guard v1 to v5 and every transaction recorded on them
- [docs/DESIGN.md](docs/DESIGN.md): each piece, the hidden-call hole in full, why soroban-sdk 28, the design notes · [docs/FIXES.md](docs/FIXES.md): everything we fixed and why · [docs/TESTING.md](docs/TESTING.md): how we tested and attacked it
- [docs/MAINNET.md](docs/MAINNET.md): the path to mainnet and adoption (audit scope, the v6 gap, mainnet USDC, keeper, Registry, OpenZeppelin, pilots) · [docs/SELL-PER-TOKEN.md](docs/SELL-PER-TOKEN.md): run a provider in front of any OpenAI-style model and get paid per token
- [docs/OPERATIONS.md](docs/OPERATIONS.md): run it step by step, the OpenAI-style API, the owner's commands, the phone check · [docs/USE-CHANNEL-GUARD.md](docs/USE-CHANNEL-GUARD.md): add channel-guard to your own smart account · [docs/COSTS.md](docs/COSTS.md) · [docs/MPP-INTEROP.md](docs/MPP-INTEROP.md) · [docs/AI-USE.md](docs/AI-USE.md) · [AGENTS.md](AGENTS.md) · [CHANGELOG.md](CHANGELOG.md) · [SECURITY.md](SECURITY.md) · [SUBMISSION.md](SUBMISSION.md)

## License

MIT for our code (see [LICENSE](LICENSE)). Vendored contracts keep their own licenses: Apache-2.0 for `contracts/channel*` and MIT (OpenZeppelin) for `contracts/pepe-account` and `contracts/ed25519-verifier`. The site serves a copy of [Motion](https://github.com/motiondivision/motion) (MIT, Copyright (c) 2024 Motion B.V.). The audio in `docs/demo.mp4` includes third-party work that our MIT license does not cover: the music is "Cat Walk" by Arulo, from Mixkit, and the sound effects are from Freesound (CC0).
