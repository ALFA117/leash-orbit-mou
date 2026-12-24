<img src="web/logo.svg" alt="Leash Orbit Mou logo: a planet with a ring and a small moon on a yellow square" width="96">

# Leash Orbit Mou

**Your AI agent pays per token. You set the limit, on-chain.**

[![CI](https://github.com/ALFA117/leash-orbit-mou/actions/workflows/ci.yml/badge.svg)](https://github.com/ALFA117/leash-orbit-mou/actions/workflows/ci.yml) [![Public record checked every few hours](https://github.com/ALFA117/leash-orbit-mou/actions/workflows/watch.yml/badge.svg)](https://github.com/ALFA117/leash-orbit-mou/actions/workflows/watch.yml)

Leash Orbit Mou lets an AI agent pay for an AI answer word by word, from a wallet whose rules it cannot break, even if its key is stolen. Built for Stellar Hacks: Full Orbit, testnet only.

## In 30 seconds

- **What it is.** Pepe, our agent, pays a provider for each batch of tokens with a signed voucher, off-chain, in about 1 ms. A thousand tokens cost two transactions: one to open a payment channel, one to close it.
- **Who it is for.** People who run agents that buy inference, data or API calls; providers that sell by usage; Stellar developers who want the policy for their own smart accounts.
- **The one new thing.** Our Soroban policy, **channel-guard**, approves a deposit into a payment channel that does not exist yet. It works out the channel's future address during the signature check and lets money go only there, only to a provider the owner approved, inside a daily budget.
- **One transaction to check.** [`5fbdc112…`](https://stellar.expert/explorer/testnet/tx/5fbdc112bc71492c884f902bfc186a93432c7d5a579cb29d2b2c5d22cfed77ef): the provider cashes out 176 tokens, paid with 143 off-chain vouchers, in one transaction (testnet, v4, 2026-12-14).
- **Watch and try.** **[The 3-minute video](https://leash-orbit-mou.vercel.app/demo.mp4)** (recorded on v5 with 9 attacks; v6 adds merchant payments and two attacks, see the [proof below](#proof-on-v6)) · **[Try to make Pepe overspend](https://leash-orbit-mou.vercel.app/#try)** · **[Landing page](https://leash-orbit-mou.vercel.app)** · **[Submission text](SUBMISSION.md)**

**What to judge.** channel-guard v1 (address prediction, approved providers, daily budget, money only into channels, a cap on the refund wait) was written on 13 December, the day before the period opened; judge v2 to v6: [every change since then](https://github.com/ALFA117/leash-orbit-mou/compare/3de1e6c...main) (`3de1e6c` is the last commit before the period). [What was built in the period](#built-during-the-submission-period).

## The problem

1. **Paying per token on-chain is too slow and too expensive.** An answer has hundreds of tokens, and one transaction per token costs more than the answer.
2. **An agent with a wallet can be tricked.** A prompt-injected agent spends whatever its key can reach. A small hot wallet still loses everything in it.
3. **Wallet rules today do not cover payment channels.** They cap how much leaves, or allow a list of known addresses. A payment channel is a new contract address every time, created in the same transaction that funds it, so no list can contain it.

## How it works

Lock a small deposit once (1 transaction), pay with signed vouchers off-chain (about 1 ms each), cash out once (1 transaction). channel-guard checks the deposit inside the signature check of Pepe's smart account. The full sequence, step by step: [docs/DESIGN.md](docs/DESIGN.md#how-it-fits-together).

```mermaid
flowchart LR
    Owner -- sets the rules --> Guard[channel-guard]
    Guard -. checks every signature .- Acct[Pepe's smart account]
    Acct -- "1 tx: lock a deposit" --> Chan[Payment channel]
    Acct -. "a signed voucher per batch of tokens, off-chain" .-> Prov[Provider]
    Prov -- "1 tx: cash out with the last voucher" --> Chan
```

## Why this is hard

In plain words:

- **The rules must approve an address that does not exist yet.** The channel is created in the same transaction that funds it.
- **The rules are asked about calls that never run.** A signature can cover hidden calls, and an approval left unused could be spent later. We found this hole in our own v3.
- **Agent payment services refuse anything unusual.** x402 facilitators refuse payments that publish extra events, so the rules must stay silent on direct payments.

The technical detail:

- **Authorizing a contract that does not exist yet.** channel-guard recomputes the factory's deployment salt (`sha256(DeploymentSaltPreimage(from, salt))`). It asks the host for the address `with_address(factory, salt).deployed_address()` will produce, then pins the inner `__constructor` and `transfer` contexts to it. The order matters: the guard sees `open` → `__constructor` → `transfer` and must refuse any transfer it did not arm itself. (This part is channel-guard v1, from 13 December.)
- **Settling every approval in the tree that signed it.** A policy is asked about every call in a signed tree, even calls that never run, and it cannot see on its own whether its approval was used. Since v6, pepe-account calls the guard's `assert_settled` at the end of `__check_auth`, after the OpenZeppelin checks, for every rule that carries the guard. If an approval is still waiting, the whole signature fails with `#4110`, so nothing is parked for later ([the hole above](#the-hole-we-found-in-our-own-policy); attack 8 below).
- **A policy that x402 facilitators accept.** x402 facilitators refuse a payment whose simulation emits any event other than the token's `transfer`, and they cap the fee they pay. So on a direct payment to a merchant the guard publishes no event, writes no new entry and extends no TTL (`contracts/channel-guard/src/guard.rs`, step 6; the account's own `__check_auth` may still renew the account's entries). The public x402.org facilitator settled one at a simulated 19,823 stroops ([`709ead3d…`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e)). The trade-off: an agent that only pays merchants needs someone to call `keep_alive`, because the guard renews none of its entries on a direct payment.

Not new, and said so: Pepe builds voucher commitments locally and signs them in about 1 ms (0.88 ms on average in the recorded run). The MPP SDK's main branch does the same since its #64 (not released; npm 0.7.1 still simulates each commitment over RPC). A test checks our bytes against the SDK's own code, and the SDK's server closed channels with Pepe's vouchers on testnet ([docs/MPP-INTEROP.md](docs/MPP-INTEROP.md)).

## Check it in 5 minutes

| Time | Do this | You see |
|---|---|---|
| 1 min | Open the [landing page](https://leash-orbit-mou.vercel.app) and click any transaction | real payments on stellar.expert |
| 1 min | [Try to make Pepe overspend](https://leash-orbit-mou.vercel.app/#try): one tap per case (a stranger, over budget, a thief's key, the approved merchant) | channel-guard answering on testnet, with a key that is public on purpose |
| 1 min | `pnpm install && pnpm test` (Node 22.12+ only) | 230 TypeScript tests, none skipped, including hostile agents and hostile providers |
| 1 min | Read [the hole we found in our own policy](#the-hole-we-found-in-our-own-policy) | the same attack working on v3 and refused on v4 |
| 1 min | Open the [proof on v6](#proof-on-v6) and the [fresh-deploy run](https://github.com/ALFA117/leash-orbit-mou/actions/runs/51651404115) | the live contracts, the Registry hash, and a clean runner blocking 11 of 11 attacks |

## Run it

```bash
pnpm llm           # optional, in another terminal: a free local model (needs brew install llama.cpp)
./scripts/run.sh   # then open http://localhost:8787
```

- **Needs.** Node 22.12+ and pnpm. The first run deploys your own copy of every contract to testnet, so it also needs Stellar CLI 30+, Rust through rustup and curl. `run.sh` lists everything missing at once, each with the command that installs it.
- **Settings.** Nothing is required. Every variable, with its default, is in [.env.example](.env.example) and [AGENTS.md](AGENTS.md#environment). The deploy writes one gitignored `.env.testnet*` file per role. `MERCHANTS=G...,G...` approves your own merchants and `MERCHANTS=none` turns direct payments off. `LLM_BASE_URL`, `LLM_MODEL` and `LLM_API_KEY` point to any server with an OpenAI-style API. With no model running, the provider uses mock text and labels it in every answer.
- **Check it.** `pnpm attacks` in another terminal runs the 11 attacks against your deployment. The same path runs on a clean GitHub runner in [`fresh-deploy.yml`](.github/workflows/fresh-deploy.yml). Its run on 2026-12-24 passed: [11 of 11 attacks blocked, the control payment allowed](https://github.com/ALFA117/leash-orbit-mou/actions/runs/51651404115).
- **Tests.** `pnpm test:contracts` runs 121 contract tests, 93 of them ours (channel-guard 87, pepe-account 6). `pnpm test` runs 230 TypeScript tests, none skipped. `pnpm lint` runs Biome. `pnpm smoke` checks the live landing and testnet without keys.
- **Clean up.** The deploy creates local Stellar identities and replaces `deployments/testnet.json` with yours:

```bash
for k in lom-deployer lom-submitter lom-provider lom-funder lom-owner-fees lom-merchant lom-provider-2; do stellar keys rm "$k"; done; rm .env.testnet*; git checkout deployments/testnet.json
```

Every step in full, the owner's commands, the emergency stop and recovery: [docs/OPERATIONS.md](docs/OPERATIONS.md).

### Use it in your own app

`pnpm gateway` gives you an OpenAI-style API on your machine. An app that already uses the OpenAI SDK changes one line (`baseURL: "http://127.0.0.1:8788/v1"`), and Pepe pays for each answer per token, inside the limits its owner set on-chain. If the leash refuses, the app gets HTTP 402 with the reason, for example `channel-guard #4104 ProviderNotApproved`. Try it with `pnpm demo`, `pnpm gateway` and `pnpm example`. Streaming, limits and a recorded testnet run: [docs/OPERATIONS.md](docs/OPERATIONS.md#use-it-in-your-own-app).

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

**Same bytes as the source.** `stellar contract build --locked` (stellar-cli 30.0.1, Rust 1.100.1 from `rust-toolchain.toml`) at this commit gives `channel_guard.wasm` with SHA-256 `34140a6b7b5c9a6eb9dfb4c707e05a309b476776497ab9fc26a3a82ea963fc5f` and `pepe_account.wasm` with `bab30437422313381f710233d6f901a24f8c54a82a8e3552613164ba450098ef`. `stellar contract fetch` returns the same bytes for the deployed guard and for both v6 accounts (Pepe's and public Pepe's). On every push, CI rebuilds all 5 wasm and prints their hashes next to the deployed contracts and these two hashes ([`scripts/check-wasm.sh`](scripts/check-wasm.sh)); a channel-guard mismatch fails the run on main (a pull request gets a warning); the others warn.

Key runs on v6 (testnet):

| Step | Transaction |
|---|---|
| Pepe opens a 0.5 USDC channel to Provider A through channel-guard v6 | [`6b9b2fc8…`](https://stellar.expert/explorer/testnet/tx/6b9b2fc8e599e1382065503adc804ebca57f307a797cb7518eebc33f7c2ccac6) |
| Pepe pays the approved merchant 0.01 USDC over x402; the public x402.org facilitator verifies (`isValid: true`) and settles it | [`709ead3d…`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e) |
| The same x402 payment to Provider A, which is not a merchant, and 0.2 USDC to the merchant, over `max_payment` | refused in simulation with `#4116 MerchantNotApproved` and `#4117 PaymentTooLarge`, so no transaction |
| The 11 attacks with the two v6 ones (`pnpm attacks`, 2026-12-23 UTC, recorded again in `web/proof.json`, local provider with Qwen2.5-1.5B) | 11 of 11 blocked: 0.2 USDC to the merchant `#4117 PaymentTooLarge`, the hidden open `#4110 UnexpectedTransfer`. The 0.01 USDC control payment was allowed (simulated, never submitted). Pepe's channel for the run: open [`119342ce…`](https://stellar.expert/explorer/testnet/tx/119342ce8177e9cbcf7ff485f272a6c24d729fb341ef21f40d11f69e3aac4943), closed alone [`e0366d14…`](https://stellar.expert/explorer/testnet/tx/e0366d1473faa87bf9ed8011f39dbbbc937ad4df015989d36b33099663045c45), 0.5 USDC back [`9c654dfd…`](https://stellar.expert/explorer/testnet/tx/9c654dfd505537796a400cddee15a403e945f788e2ae59f0849f5a3324c8dc3e) |
| A fresh deployment on a clean GitHub runner (`fresh-deploy.yml`, 2026-12-24) | [11 of 11 attacks blocked, the control payment allowed](https://github.com/ALFA117/leash-orbit-mou/actions/runs/51651404115) |

channel-guard cannot be upgraded in place, so each version is a new deployment with a new account. v1 to v5, and every transaction recorded on them, are in [docs/HISTORY.md](docs/HISTORY.md).

## What is unfinished or mocked

- **Testnet only**, with Circle's testnet USDC. Nothing here has run on mainnet.
- **Not audited.** Do not put real money in it.
- **No paying customers yet.** Every run here was ours.
- **Mock model when none is running.** The provider then streams mock text and labels it in every answer. The payments are real either way.
- **The landing shows a recorded run.** The live demo signs with testnet keys, so it runs on your machine. Only the try-it box on the landing talks to testnet live, and it only simulates.
- **The MPP SDK is an unreleased commit** (`59a6c8d`). Its API may change before the next release. Only one direction was built: the SDK's server takes Pepe's vouchers. Our provider does not accept MPP credentials, so the SDK's client cannot pay it.
- **Smart Account Kit was run with one wallet per guard version** (v5 and v6, on testnet). The demo relies on an internal kit call (`setConnectedState`) to connect a wallet with an Ed25519 owner instead of a passkey.
- **x402 depends on a public test service.** The x402.org facilitator can change its fee ceiling, rules or uptime. `interop/x402` has a local facilitator as a fallback.
- **`keep_alive` needs a keeper.** On direct payments the guard extends no TTL on purpose, so they add no rent to an x402 payment. An agent that only pays merchants needs the owner or someone else to call `keep_alive` every few weeks. Nothing in this repo does that on a schedule. Records live 30 days and settings 90 days.
- **The budget is a UTC calendar day.** It resets at 00:00 UTC, so up to twice the daily limit can leave within seconds around midnight UTC.
- **The guard does not see vouchers.** Money already in an open channel can be spent with that provider until the channel closes, even after a freeze. Keep deposits small; ours are 0.5 USDC.
- **channel-guard cannot be upgraded.** Each version is a new contract and a new account.
- **Registry name is unverified.** channel-guard v6 is published in the Stellar Registry on testnet as `unverified/channel-guard` 0.6.0 ([`9afbbf6f…`](https://stellar.expert/explorer/testnet/tx/9afbbf6ff4d630ce6460491cc45cedefdb30494246e0c33adb2210d1adb99392)). The verified namespace needs approval from the registry's governance, which we have not asked for.
- **Gateway limits.** The OpenAI-style API refuses tools, images, JSON mode, `stop` and several answers per request (see [Use it in your own app](docs/OPERATIONS.md#use-it-in-your-own-app)).

## Who it is for

- **People who run agents that buy inference, data or API calls.** They want to give an agent money and go to sleep. The most a stolen key can lock up in a day is the daily budget, and only in channels to providers they chose.
- **Providers that sell by usage.** They get paid while they stream, need no accounts or card details, and risk about 32 unpaid tokens on a channel.
- **Stellar developers.** channel-guard is a separate policy contract for any OpenZeppelin smart account, not tied to our demo or to AI. [How to use it in your account](docs/USE-CHANNEL-GUARD.md).

When not to use it: for a single purchase, a normal payment is simpler, because a channel costs two transactions. We have not tested this with paying customers yet.

## What already exists, and what is new

Stellar already has good ways for an agent to pay. They solve how the money moves. channel-guard solves how much an agent with a stolen key can do through a channel.

| | Pays per | On-chain cost | Who limits the agent |
|---|---|---|---|
| [x402](https://stellar.org/x402) | request | settled through a facilitator | smart account policies can be added; they check plain transfers |
| [MPP channel](https://developers.stellar.org/docs/build/agentic-payments/mpp/channel-guide) | request, with off-chain vouchers | open and close | the guide describes no limit on the agent's key |
| OpenZeppelin `spending_limit`, `recipient_guard` (#1008, pre-release v0.9.0-rc.1) | not a payment method | none | `spending_limit`: the amount only; `recipient_guard`: transfers to addresses known in advance |
| **This project** | batch of tokens, while the answer streams; or one direct payment to an approved merchant | open and close; one transaction per direct payment | **channel-guard: approved providers, approved merchants with a cap per payment, one daily budget, limit per provider and freeze, including for channels that do not exist yet** |

**Why existing policies are not enough.** OpenZeppelin's [`spending_limit`](https://github.com/OpenZeppelin/stellar-contracts/blob/main/packages/accounts/src/policies/spending_limit.rs) caps how much leaves, not where it goes. Its [`recipient_guard`](https://github.com/OpenZeppelin/stellar-contracts/blob/main/packages/accounts/src/policies/recipient_guard.rs) (merged in #1008 and shipped in the [v0.9.0-rc.1](https://github.com/OpenZeppelin/stellar-contracts/releases/tag/v0.9.0-rc.1) pre-release of 4 December 2026; not yet in a stable release or on crates.io) allows transfers to a list of known addresses. A payment channel is a **new contract address every time**, created inside the same transaction that funds it. An allowlist of addresses cannot contain an address that does not exist yet. For direct payments, recipient_guard's own docs suggest it for an AI agent that pays with a token; channel-guard v6 merchants add a cap on each payment and one daily budget shared with the channels under the same policy.

channel-guard does not replace these. We ran it with each of them on testnet:

- **MPP.** We use the same channel contracts as MPP. The official MPP SDK, unmodified, served answers on a channel Pepe opened through channel-guard v5 and closed it on-chain, twice: open [`4f543596…`](https://stellar.expert/explorer/testnet/tx/4f543596d45420a2adbd9f8b3c4d33c6a0aa1e29501ac0672a4aa3bb1b41f2b4) and close [`df7a9efa…`](https://stellar.expert/explorer/testnet/tx/df7a9efa427f9d6094737ece2fcdeec67ad9d8f3f2e65e23b820c4fc3a26fb44), then open [`2e012125…`](https://stellar.expert/explorer/testnet/tx/2e012125dc7ac6e048635d0bc550bfef2722b6ae882f575e9922046690ac0a09) and close [`cf7bc350…`](https://stellar.expert/explorer/testnet/tx/cf7bc3506bae44e7f409c18571d6a281c9712642bda5562099abf3a4762bee6b). The SDK used is an unreleased commit (`59a6c8d`), because the npm release cannot read Protocol 30 ledgers. Our provider now checks vouchers with the same strict ed25519 rules as the network and the SDK. Details: [docs/MPP-INTEROP.md](docs/MPP-INTEROP.md).
- **x402.** On v6, Pepe's leashed smart account paid an approved merchant 0.01 USDC through the public x402.org facilitator, which verified and settled it: [`709ead3d…`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e). The simulated fee was 19,823 stroops (resource fee 19,723 plus 100 for inclusion), under the 50,000-stroop default ceiling of the `@x402/stellar` facilitator (the public facilitator does not publish its own). The same payment to a provider, which is not a merchant, is refused with `#4116 MerchantNotApproved`, and 0.2 USDC, over the 0.1 USDC cap, with `#4117 PaymentTooLarge`. On a direct payment the guard publishes no event and extends no TTL, because x402 facilitators refuse payments that emit any event other than the token's `transfer`. Details: [interop/x402](interop/x402/README.md).
- **Smart Account Kit.** channel-guard v6 was added with the ordinary `add_context_rule` to a wallet running the canonical OpenZeppelin `stellar-accounts` v0.8.0 wasm, deployed and signed with [Smart Account Kit](https://github.com/stellar/smart-account-kit) 0.11.1. The agent rule opened a guarded channel, paid an approved merchant 0.01 USDC directly, was refused a transfer to a stranger (#4116), a payment over `max_payment` (#4117) and a channel to a stranger (#4104), and got its channel money back. Run of 2026-12-23, 03:49–03:51 UTC; every hash is in [interop/sak/result-testnet.v6.json](interop/sak/result-testnet.v6.json). The v5 run of 2026-12-22 is kept in [interop/sak/result-testnet.json](interop/sak/result-testnet.json).

As far as we know, no other smart-account policy guards payment channels that do not exist yet. Tell us if we missed one. That core idea is channel-guard v1, from 13 December; what we built on it during the period is listed in the next section.

## Costs

**Use x402 for one-off requests.** A channel pays off with repeated, small payments. In our recorded run, 143 payments for 176 tokens needed 2 transactions, with 0.138 XLM in testnet fees for both. One transaction per payment would have been 143. With v6 the same leashed account can do both. What each step costs today, and the break-even against x402 (a few dozen paid requests on v6 when the open renews nothing, a few hundred when it does): [docs/COSTS.md](docs/COSTS.md), from `pnpm costs`.

## Attacks, 11 of 11 stopped

**Try it yourself, no setup.** The landing's [Try to make Pepe overspend](https://leash-orbit-mou.vercel.app/#try) box asks a second smart account, *public Pepe*, to pay whoever and however much you choose. Its agent key is published in [deployments/public-pepe.json](deployments/public-pepe.json) on purpose, and it holds 1,000 testnet USDC under a 0.5 USDC daily budget. The request is signed with that key and simulated in enforcing mode by a small Vercel function ([src/live/try.ts](src/live/try.ts)), so channel-guard answers on testnet and nothing is sent. The function holds no secret of ours. Five one-tap cases, each run live on testnet when tapped: a channel to a stranger (#4104), a channel over the daily budget (#4105), a channel whose payments a thief's key signs (#4115), and a direct payment to the approved merchant of 0.01 USDC (allowed while today's shared 0.5 USDC budget lasts; it resets at 00:00 UTC) or 0.2 USDC (#4117, over its 0.1 USDC cap). Each visitor gets a few tries a minute, because the testnet RPC is shared; only requests that parse count, and a refused request says how many seconds to wait. From the command line: `pnpm try-public open random 0.1 12`.

`pnpm attacks` (or the buttons on the demo page) signs each attack with the real keys. It sends each one through simulation in enforcing mode, which runs the same `__check_auth` path the network runs on submit. Attacks 7 and 8 only simulate: even if the guard allowed one, nothing would be sent. Not all 11 are stopped by channel-guard. channel-guard stops 7: attacks 1 to 4 and 6 to 8 (attack 8 through pepe-account's `assert_settled` call). The Soroban host stops attack 5: Pepe's key cannot call its own rulebook, because the guard is the agent rule's own policy and the host refuses the re-entry. The channel contract stops 9 and 10, a forged and a replayed voucher. The provider stops 11, off-chain, at the 32-token credit window.

After the attacks comes one **control, not an attack**: Pepe pays the approved merchant 0.01 USDC, inside every limit. It must be allowed, so the run shows the leash is not just refusing everything. It is only simulated and never submitted by us, and it is not counted in "11 of 11". The signed authorization does reach the testnet RPC inside the simulation request, so on a simulation-only run signatures expire two ledgers ahead (about 10 seconds) instead of the usual 60 (about 5 minutes). `pnpm attacks` exits 0 only when every attack is blocked and the control is allowed.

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

## The hole we found in our own policy

`__check_auth` receives every call the agent signed, **even calls the transaction never makes**. Until v4, channel-guard did not account for that. A thief with Pepe's key could sign a harmless `close_start` with a hidden `top_up` under it (the policy approved that deposit), wait, even until the owner had frozen Pepe, and then use the saved approval to move the money. The money could only reach a channel of a provider that was approved at the time, but it got past the freeze. We ran it on testnet with real keys:

| | Hidden call signed | Owner freezes | The thief moves 0.3 USDC |
|---|---|---|---|
| v3 | [`d6eabb87…`](https://stellar.expert/explorer/testnet/tx/d6eabb87f2139d49888742f9e21fc26a39ffb84fda643246b70722b458042515) | [`796e3ee9…`](https://stellar.expert/explorer/testnet/tx/796e3ee9d63363a3654ea3cd45ce2f50e1119dd727e4f2b2770209b01638aa6d) | **it worked**: [`87f84b9d…`](https://stellar.expert/explorer/testnet/tx/87f84b9d8bad220f5efb2cfd9d7492add5d32e0a15791da4d1ea7446b6bcde15) |
| v4 | [`19de43ac…`](https://stellar.expert/explorer/testnet/tx/19de43ac0160b94d05294db08f10257dc85c3853804715a6e276fd5e6774366a) | [`9337ac6e…`](https://stellar.expert/explorer/testnet/tx/9337ac6e44b71f753f7b2cd34978c42811b2b28e25251a89def7a128d999c487) | **refused**: `#4110 UnexpectedTransfer` |

In v4 an approval is only valid in the ledger that wrote it, the transfer checks the provider again, and a channel cannot be recorded twice. Four contract tests cover it, and `pnpm prove-hidden-call` repeats it on testnet.

This is a known class of bug, not a new discovery: the [Perch recovery docs](https://github.com/stellar-registry/perch/blob/main/docs/DEFERRED.md) describe the same pattern for their own policy. What we add is a working exploit on our own v3, on testnet, and the fixes in v4 and v6 (`assert_settled`, see [Why this is hard](#why-this-is-hard)). One case is still accepted on v6, see [Honest notes](#honest-notes). The full story: [docs/DESIGN.md](docs/DESIGN.md#the-hidden-call-hole-in-full).

## Honest notes

- **Where the keys live.** The demo plays the owner, Pepe and the provider on one machine, so it loads all the keys. `pnpm agent` and `pnpm reclaim` read only Pepe's two files: its agent key (`.env.testnet`) and its payment key (`.env.testnet.vouchers`). In a real deployment, keep the owner's key off Pepe's machine: whoever has it can change every limit.
- **The channel factory has an admin**, who can change the code of future channels. Here it is the deployer's key, which is in no file Pepe reads. The provider refuses channels whose code it does not know.
- **Built with an AI assistant.** Most of the code and docs were drafted with Claude (Anthropic) through Claude Code, and every non-merge commit says so (merge commits carry no trailer). The product itself runs an open model locally. What the AI did and how each claim is checked: [docs/AI-USE.md](docs/AI-USE.md).
- **Every link is checked.** `pnpm verify-live` confirms that the landing, the video and each of the transactions and contracts linked here exist on testnet. It is scheduled every hour on GitHub Actions; GitHub delays scheduled runs, so in practice it runs every few hours, and on every push to `main`.
- **What a stolen key can still do.** Since v5 the owner pins the key that signs Pepe's payments, and it lives in its own file (`.env.testnet.vouchers`), apart from Pepe's agent key. A thief with only the agent key can no longer open a channel and spend the budget on answers for themselves (`#4115`). A thief with both keys still can, up to the daily budget and only with approved providers. Since v6 a thief with the agent key can also pay the approved merchants directly, up to `max_payment` each time and inside the same daily budget. They still cannot pay anyone else, go over the budget, or keep the money. After a freeze, money already inside an open channel can still pay that provider, up to the deposit; Pepe or the owner can close it.
- **Timing.** Development started on 13 December 2026, the day before the submission period opened on 14 December, 10:00 (UTC-6). The commit history shows exactly what was written when. The rules score only work done during the submission period; every commit dated 13 December is pre-period work.
- **Reused code.** The payment channel and factory come from [stellar-experimental/one-way-channel](https://github.com/stellar-experimental/one-way-channel) @25dea1b (Apache-2.0, license kept). The smart account and Ed25519 verifier come from [OpenZeppelin stellar-contracts](https://github.com/OpenZeppelin/stellar-contracts) @a6e0042 (MIT). Our changes: soroban-sdk 28 for the channels, and a new constructor for the account. **channel-guard, the TypeScript client, the provider, Pepe and the demo are ours.**
- **Known gap in v6: a hidden open that carries its own deposit.** Pepe's key can hide a complete `factory.open` (the constructor and the deposit transfer included) under another call it signs, such as a 0.01 USDC merchant payment. `assert_settled` passes because the hidden transfer uses up the approval the hidden constructor wrote. The transaction never makes those calls, so no money moves and no channel is created. But the guard has already charged the deposit to today's budget, recorded the salt, and published `ChannelApproved` for a channel that does not exist. A hidden `top_up` with its transfer is charged the same way. Nothing can be taken: that address holds no contract, a bare transfer to it is refused, and a real open with the salt is refused with `#4113`. The harm is to Pepe's own daily budget and to anyone who reads `ChannelApproved` as proof of a channel. Three contract tests (`known_gap_*` in `contracts/channel-guard/src/test.rs`) pin this behaviour, and a simulation on the live v6 deployment accepted the hidden full open. Attack 8 hides the open without its transfer, which v6 refuses. A fix needs a new guard, for example charging only when the deposit transfer really runs.
- **Attacks are rejected in simulation.** A transaction that fails auth cannot be assembled for submission, so blocked attacks leave no transaction hash. That is the point: they cost nothing and never reach the ledger.
- **Token counting.** Pepe cannot see the model's own count, so both sides bill an estimate from the exact text delivered: 5 characters per token, so they always agree. In the run above, three answers were billed 65, 36 and 75 tokens, and the model counted 62, 42 and 68. Other models and languages will differ. The model's count is reported alongside.
- **The MPP SDK.** `@stellar/mpp` 0.7.1 on npm fails on Protocol 30 (`unknown StellarValueType member for value 3`; fixed on its `main`, not released). Pepe uses the channel contracts directly and builds commitments locally. The interop runs in `interop/mpp` use the SDK's unreleased commit `59a6c8d`, built from GitHub without changes.

## Built during the submission period

channel-guard v1 was written on 13 December, the day before the period opened: address prediction, approved providers, the daily budget, money only into channels (errors #4102 and #4110) and a cap on the refund wait (#4108), with 16 contract tests and 11 TypeScript tests ([the 13 December commits](https://github.com/ALFA117/leash-orbit-mou/commits/3de1e6c), ending at `3de1e6c`). Everything below was built from 14 December ([compare](https://github.com/ALFA117/leash-orbit-mou/compare/3de1e6c...main)). Dates are Mexico City time.

- **The hidden-call hole, found on v3 and closed in v4** (14 Dec), and **`assert_settled` in pepe-account v6** (19 Dec).
- **A real freeze and a pinned voucher key** (v5, 18 Dec), and **direct payments to approved merchants** that the public x402.org facilitator settled (19 to 21 Dec).
- **The owner CLI** (22 Dec), **the Stellar Registry** entry `unverified/channel-guard` 0.6.0 (21 Dec), and **interop** with Smart Account Kit and the MPP SDK on testnet (19 to 22 Dec).
- Limits per provider (v2) and no new money for removed providers (v3), a provider and a Pepe that survive hostile peers, the OpenAI-style API, CI, the reuse guide and the video (14 to 22 Dec).

In numbers: channel-guard went from v1 to v6 and from 16 to 87 contract tests; pepe-account gained 6 tests of its own; the TypeScript tests went from 11 to 230. The full table, with where each piece lives: [docs/HISTORY.md](docs/HISTORY.md#built-during-the-submission-period). [CHANGELOG.md](CHANGELOG.md) has the commits.

## Repository map

| Path | What is there |
|---|---|
| [`contracts/channel-guard`](contracts/channel-guard) | **our policy** (v6): `src/guard.rs` has the rules and errors, `src/test.rs` the 87 tests |
| [`contracts/pepe-account`](contracts/pepe-account) | Pepe's OpenZeppelin smart account: owner rule, leashed agent rule, the `assert_settled` call |
| [`contracts/channel`](contracts/channel), [`channel-factory`](contracts/channel-factory), [`ed25519-verifier`](contracts/ed25519-verifier) | reused contracts: the stellar-experimental channel and factory (moved to soroban-sdk 28), the OpenZeppelin verifier |
| [`src/agent`](src/agent), [`src/provider`](src/provider) | Pepe, who counts tokens and signs vouchers, and the provider, who streams tokens and cashes out |
| [`src/gateway`](src/gateway), [`examples/`](examples) | the OpenAI-style API and a small app that uses it |
| [`src/owner`](src/owner) | the owner's commands (`pnpm run owner`) and the two testnet proofs |
| [`src/demo`](src/demo), [`src/live`](src/live), [`web/`](web) | the demo server and its attacks, the try-it function, the landing and `web/proof.json` |
| [`interop/`](interop) | channel-guard with x402, the MPP SDK and Smart Account Kit, on testnet |
| [`scripts/`](scripts), [`test/`](test) | `run.sh`, the deploy, `verify-live.ts`, `check-wasm.sh`; the TypeScript tests |
| [`deployments/`](deployments) | contract IDs: `testnet.json` and `public-pepe.json` are v6, `*.v1.json` to `*.v5.json` the older ones |

## DESIGN_NOTES

The landing and the demo page were redesigned on 2026-12-16 and 2026-12-17: ink black and one yellow, Figtree for text, JetBrains Mono for code, nothing under 14 px, three button levels. The logo (`web/logo.svg`) is a planet with a ring and a small moon: the owner, the leash and Pepe. Before and after pictures, type, color, buttons and motion: [docs/DESIGN.md](docs/DESIGN.md#design-notes-logo-type-color-and-page-structure).

## FIX_NOTES

Two security fixes in our own policy: an approval saved and used after a freeze (v1 to v3, [above](#the-hole-we-found-in-our-own-policy)), and a removed provider that could still receive money through `top_up` (v1 and v2; v3 refuses with `#4104`). The provider and Pepe were hardened against hostile peers: bad messages, free tokens, fake channels, lost vouchers. Pepe no longer overpays about 40% with a real model. The full list, with phone-width and accessibility fixes: [docs/FIXES.md](docs/FIXES.md).

## Two-minute phone check

Start the demo with `HOST=0.0.0.0 pnpm demo` on a network you trust, because it signs with the testnet keys, and open `http://<your-mac-ip>:8787` on the phone. Check: no sideways scroll, *Run all 11 attacks* marks all eleven *Blocked* and the control *Allowed*, the cash-out link opens stellar.expert, every button is easy to hit with a thumb, light and dark switch and stay, and nothing moves with *Reduce motion*. All seven steps: [docs/OPERATIONS.md](docs/OPERATIONS.md#two-minute-phone-check).

## More

- [docs/HISTORY.md](docs/HISTORY.md): what was built in the period, channel-guard v1 to v5 and every transaction recorded on them
- [docs/DESIGN.md](docs/DESIGN.md): each piece, the hidden-call hole in full, why soroban-sdk 28, the design notes · [docs/FIXES.md](docs/FIXES.md): everything we fixed and why
- [docs/OPERATIONS.md](docs/OPERATIONS.md): run it step by step, the OpenAI-style API, the owner's commands, the phone check · [docs/USE-CHANNEL-GUARD.md](docs/USE-CHANNEL-GUARD.md): add channel-guard to your own smart account
- [docs/COSTS.md](docs/COSTS.md) · [docs/MPP-INTEROP.md](docs/MPP-INTEROP.md) · [docs/AI-USE.md](docs/AI-USE.md) · [AGENTS.md](AGENTS.md) · [CHANGELOG.md](CHANGELOG.md) · [SECURITY.md](SECURITY.md) · [SUBMISSION.md](SUBMISSION.md)

## License

MIT for our code (see [LICENSE](LICENSE)). Vendored contracts keep their own licenses: Apache-2.0 for `contracts/channel*` and MIT (OpenZeppelin) for `contracts/pepe-account` and `contracts/ed25519-verifier`.
