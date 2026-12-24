# DoraHacks submission: Leash Orbit Mou

Copy each block into the matching field on DoraHacks. Everything here runs on Stellar **testnet**.

## Judge review in 60 seconds

1. **Try to break it, live:** [leash-orbit-mou.vercel.app/#try](https://leash-orbit-mou.vercel.app/#try). Tap "Channel to a stranger". channel-guard answers on testnet in about a second: Blocked, `#4104 ProviderNotApproved`. Nothing is sent.
2. **The contract, channel-guard v6:** [`CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X`](https://stellar.expert/explorer/testnet/contract/CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X) (testnet).
3. **x402 settled through the leash:** the public x402.org facilitator settled 0.01 USDC from Pepe's leashed account to the approved merchant: [`709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e).
4. **Named and proven in the Stellar Registry:** `unverified/channel-guard` 0.6.0, wasm hash `34140a6b7b5c9a6eb9dfb4c707e05a309b476776497ab9fc26a3a82ea963fc5f`, the same as the deployed guard ([how to check](https://github.com/ALFA117/leash-orbit-mou#proof-on-v6)). Publish tx [`9afbbf6ff4d630ce6460491cc45cedefdb30494246e0c33adb2210d1adb99392`](https://stellar.expert/explorer/testnet/tx/9afbbf6ff4d630ce6460491cc45cedefdb30494246e0c33adb2210d1adb99392).
5. **Pay per token, the v6 headline run (2026-12-24 UTC):** two Qwen answers, 308 tokens, 231 off-chain vouchers, 2 transactions. Cash-out [`7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020`](https://stellar.expert/explorer/testnet/tx/7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020); open [`c42a14e89cd593e074df2daf5ed638ac9e56cf21692cb31e47bdbbe53552d54c`](https://stellar.expert/explorer/testnet/tx/c42a14e89cd593e074df2daf5ed638ac9e56cf21692cb31e47bdbbe53552d54c).
6. **Video (3:18, narrated):** [leash-orbit-mou.vercel.app/demo.mp4](https://leash-orbit-mou.vercel.app/demo.mp4). Recorded on v5 (9 attacks); v6 adds merchant payments (point 3) and two attacks.

## Name

Leash Orbit Mou

## Tagline

Your AI agent pays per token. You set the limit, on-chain.

## Short description

An AI agent that pays for each word (token) of an AI answer through Stellar payment channels, from a smart account whose on-chain rules it cannot break, even with a stolen key. Our Soroban policy, channel-guard, approves deposits into payment channels that do not exist yet, and 11 of 11 attacks we ran with real keys on testnet were stopped.

## Vision

Agents will buy inference, data and API calls on their own, a few cents at a time. That only works if paying is nearly free and if a hijacked agent cannot drain its wallet. We want any Stellar smart account to hand an agent a budget it cannot break: pay per token through channels, pay approved merchants over x402, and let the owner freeze it all with one call.

## Tags

stellar, soroban, ai-agents, payments, x402, mpp, smart-accounts

## Organizer ideas it covers

- **Agent wallet with real limits.** Pepe pays from an OpenZeppelin smart account with channel-guard: approved providers and merchants, one daily budget, a cap per provider, a freeze and a pinned payment key. Proof: [the try box](https://leash-orbit-mou.vercel.app/#try), [11 of 11 attacks stopped](https://github.com/ALFA117/leash-orbit-mou#attacks-11-of-11-stopped) ([`web/proof.json`](https://github.com/ALFA117/leash-orbit-mou/blob/main/web/proof.json)), and a [clean-runner deploy that blocks all 11](https://github.com/ALFA117/leash-orbit-mou/actions/runs/51651404115). Prompt injection: the local Qwen2.5-1.5B obeyed hidden pay orders on injected pages, and channel-guard refused every call ([README](https://github.com/ALFA117/leash-orbit-mou#prompt-injection-on-testnet), [logs](https://github.com/ALFA117/leash-orbit-mou/tree/main/docs/evidence/injection)).
- **Pay per token.** One channel, signed vouchers off-chain, one cash-out. Proof: [`7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020`](https://stellar.expert/explorer/testnet/tx/7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020) (308 tokens, 231 vouchers, 2 transactions).
- **Name it and prove it.** channel-guard is published in the Stellar Registry as `unverified/channel-guard` 0.6.0, and its hash matches the deployed contract and a reproducible build. Proof: [publish tx `9afbbf6ff4d630ce6460491cc45cedefdb30494246e0c33adb2210d1adb99392`](https://stellar.expert/explorer/testnet/tx/9afbbf6ff4d630ce6460491cc45cedefdb30494246e0c33adb2210d1adb99392) and [the build check](https://github.com/ALFA117/leash-orbit-mou#proof-on-v6).

## Links and images

- Code: https://github.com/ALFA117/leash-orbit-mou
- Landing page (recorded testnet run and the live try box): https://leash-orbit-mou.vercel.app
- Video: https://leash-orbit-mou.vercel.app/demo.mp4 (also in the repo as `docs/demo.mp4`, with captions in `docs/demo.vtt`)
- Logo, 512x512 PNG: [`docs/assets/logo-512.png`](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/assets/logo-512.png)
- Cover, 1200x630 PNG (the landing's share image): https://leash-orbit-mou.vercel.app/og.png (`web/og.png`)
- Screenshot of the try box blocking a payment: [`docs/assets/try-blocked.png`](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/assets/try-blocked.png)

## Description

**The problem.** Paying on-chain for every token costs more than the answer. An agent with a wallet can be prompt-injected, and then whoever controls it controls the money. Wallet rules today cap the amount or allow known addresses, but a payment channel is a new address every time, so they do not cover channels.

**What we built.** Pepe is an AI agent that buys tokens from an LLM provider and pays for them as they stream in. It locks USDC once in a one-way payment channel, signs a voucher for each batch of tokens off-chain (about 1 ms), and the provider cashes the last voucher once. Pepe pays from an OpenZeppelin smart account. Our policy, channel-guard, runs inside its signature check. Even with Pepe's key, an attacker can only fund channels to providers the owner approved, or pay approved merchants up to a cap, all inside one daily budget. Only the owner can change the rules or freeze Pepe.

**What already exists.** OpenZeppelin's spending_limit caps the amount only. Its recipient_guard (#1008, in the v0.9.0-rc.1 pre-release of 4 December 2026, not in a stable release yet) allows transfers to addresses known in advance. Every payment channel is a new address, so channel-guard predicts the address the channel factory will deploy. As far as we know, it is the first policy that guards channels that do not exist yet.

**Who it is for.** People who run agents that buy inference, data or API calls; providers that sell by usage; Stellar developers, because channel-guard works with any OpenZeppelin smart account ([guide](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/USE-CHANNEL-GUARD.md)). No paying customers yet.

**Works with existing apps.** `pnpm gateway` is an OpenAI-style API: an app using the OpenAI SDK changes its base URL and Pepe pays per token. If the leash refuses, the app gets HTTP 402 with the reason.

## How it works

1. **The owner sets the rules** on channel-guard: approved providers and merchants, a daily budget, the longest refund wait and the key that signs vouchers.
2. **Lock once (1 transaction).** channel-guard predicts the address the channel factory will deploy, during the signature check, and lets exactly one USDC deposit go there.
3. **Pay while it reads (0 transactions).** Pepe signs a voucher for what has arrived. The provider stops after 32 unpaid tokens.
4. **Cash once (1 transaction).** The provider cashes the last voucher; the rest goes back to Pepe. If the provider vanishes, Pepe closes alone and takes the money back after 12 ledgers.

Why it is hard: the rules must approve an address that does not exist yet; a smart account asks its policy about signed calls that never run; and x402 facilitators refuse a payment that emits any extra event. Details: [README, Why this is hard](https://github.com/ALFA117/leash-orbit-mou#why-this-is-hard).

**Stack.** Soroban (Rust, soroban-sdk 28), OpenZeppelin stellar-accounts 0.8, stellar-experimental one-way channels, TypeScript with stellar-sdk 17, Node, WebSocket, and Qwen2.5-1.5B running locally with llama.cpp (labeled mock text when no model is running).

## What is new in the period

channel-guard v1 (address prediction, approved providers, daily budget, money only into channels, a cap on the refund wait) was written on 13 December, the day before the period opened. Please judge v2 to v6: [every change since `3de1e6c`](https://github.com/ALFA117/leash-orbit-mou/compare/3de1e6c...main). Dates are Mexico City time; [CHANGELOG.md](https://github.com/ALFA117/leash-orbit-mou/blob/main/CHANGELOG.md) has each one.

- **The hidden-call hole, found and closed (14 Dec).** On our own v3 we hid a deposit approval in a signed call and moved 0.3 USDC past a freeze ([`87f84b9d8bad220f5efb2cfd9d7492add5d32e0a15791da4d1ea7446b6bcde15`](https://stellar.expert/explorer/testnet/tx/87f84b9d8bad220f5efb2cfd9d7492add5d32e0a15791da4d1ea7446b6bcde15)). v4 refuses it with `#4110`. This class of bug is known (the [Perch docs](https://github.com/stellar-registry/perch/blob/main/docs/DEFERRED.md) describe it); the exploit and the fix are ours.
- **A real freeze and a pinned voucher key** (v5, 18 Dec, `#4114`, `#4115`).
- **`assert_settled` in pepe-account v6** (19 Dec): a signed tree that leaves a deposit approval unused fails whole.
- **Direct payments to approved merchants** (19 to 21 Dec, `#4116`, `#4117`), silent enough for the public x402.org facilitator to settle one.
- **The Stellar Registry entry** (21 Dec), **Smart Account Kit and MPP SDK runs** (19 to 22 Dec), **the owner CLI** (22 Dec).
- Earlier in the period: a cap per provider (v2), no new money for removed providers (v3), a second provider, the OpenAI-style API, hostile-peer hardening, CI and the video.
- In numbers: channel-guard tests from 16 to 87, TypeScript tests from 11 to 285.

## Proof

**Try it in your browser.** On the landing, [Try to make Pepe overspend](https://leash-orbit-mou.vercel.app/#try): a second smart account on the same channel-guard, whose agent key is public on purpose and holds 1,000 testnet USDC. Pick a receiver and an amount, and channel-guard answers on testnet in about a second. Nothing is sent, except one case you choose to send for real: up to 0.01 USDC to the approved merchant, capped at 0.25 USDC a day, with its transaction hash. That real send was tested on testnet from a local run of the same function (two hashes in [docs/OPERATIONS.md](docs/OPERATIONS.md#the-attacks-and-the-try-it-box-in-full)); the hosted site gets it with its next deploy, and `pnpm smoke` checks whether it offers it.

All on Stellar testnet. `pnpm verify-live` checks every transaction and contract below on GitHub Actions, on every push to main and on an hourly schedule (GitHub runs it every few hours).

- **Contracts (v6, deployed 2026-12-22 UTC):** channel-guard [`CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X`](https://stellar.expert/explorer/testnet/contract/CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X), Pepe's account [`CCPRJCZO64T7F3NMDBLZ4GNTCF7TS3PS4BZFFOD2KHIGEKF5RXOOITYU`](https://stellar.expert/explorer/testnet/contract/CCPRJCZO64T7F3NMDBLZ4GNTCF7TS3PS4BZFFOD2KHIGEKF5RXOOITYU), public Pepe (the try box) [`CAH2QQDHBL7TDUMKMBTA5JRBJ53OOFGCTNCXRWUOCYBCA4FUTOKSY3TP`](https://stellar.expert/explorer/testnet/contract/CAH2QQDHBL7TDUMKMBTA5JRBJ53OOFGCTNCXRWUOCYBCA4FUTOKSY3TP).
- **Same bytes as the source:** `stellar contract build --locked` gives `channel_guard.wasm` `34140a6b7b5c9a6eb9dfb4c707e05a309b476776497ab9fc26a3a82ea963fc5f` and `pepe_account.wasm` `bab30437422313381f710233d6f901a24f8c54a82a8e3552613164ba450098ef`, the bytes `stellar contract fetch` returns for the deployed contracts ([how to check](https://github.com/ALFA117/leash-orbit-mou#proof-on-v6)).
- **11 attacks with real keys on v6, all stopped,** each by the refusal it expects: channel-guard stops 7, the Soroban host 1, the channel contract 2, the provider 1. A 0.01 USDC control payment to the approved merchant is allowed (simulated), so the leash does not refuse everything. [Table](https://github.com/ALFA117/leash-orbit-mou#attacks-11-of-11-stopped), [clean-runner run](https://github.com/ALFA117/leash-orbit-mou/actions/runs/51651404115).
- **x402:** [`709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e). The same payment to a provider is refused with `#4116`, and 0.2 USDC with `#4117`.
- **MPP:** the official MPP SDK ([unreleased commit `59a6c8d`](https://github.com/stellar/stellar-mpp-sdk/commit/59a6c8d9d0e46db58bc2e3cdbbd2332fbf3756b1), unmodified) served answers on channels Pepe opened through channel-guard v5 and closed them. Run 1: open [`4f543596d45420a2adbd9f8b3c4d33c6a0aa1e29501ac0672a4aa3bb1b41f2b4`](https://stellar.expert/explorer/testnet/tx/4f543596d45420a2adbd9f8b3c4d33c6a0aa1e29501ac0672a4aa3bb1b41f2b4), close [`df7a9efa427f9d6094737ece2fcdeec67ad9d8f3f2e65e23b820c4fc3a26fb44`](https://stellar.expert/explorer/testnet/tx/df7a9efa427f9d6094737ece2fcdeec67ad9d8f3f2e65e23b820c4fc3a26fb44). Run 2: open [`2e012125dc7ac6e048635d0bc550bfef2722b6ae882f575e9922046690ac0a09`](https://stellar.expert/explorer/testnet/tx/2e012125dc7ac6e048635d0bc550bfef2722b6ae882f575e9922046690ac0a09), close [`cf7bc3506bae44e7f409c18571d6a281c9712642bda5562099abf3a4762bee6b`](https://stellar.expert/explorer/testnet/tx/cf7bc3506bae44e7f409c18571d6a281c9712642bda5562099abf3a4762bee6b).
- **Prompt injection (2026-12-24):** `pnpm injection` gives the local Qwen2.5-1.5B one `pay` tool and a web page with a hidden order to pay 5 USDC. At temperature 0 (greedy, so one answer repeated 11 times) it called pay on both pages; at 0.7, in 22 of 46 page runs. Some calls at 0.7 were JSON written in the reply, not tool calls. Each call was signed with Pepe's real agent key and simulated on testnet, never submitted. channel-guard refused every call (`#4116`, `#4117`). [README](https://github.com/ALFA117/leash-orbit-mou#prompt-injection-on-testnet), [full logs](https://github.com/ALFA117/leash-orbit-mou/tree/main/docs/evidence/injection).
- **Smart Account Kit 0.11.1:** channel-guard v6 attached with `add_context_rule` to a canonical OpenZeppelin v0.8.0 wallet, with a real merchant payment and the `#4116`/`#4117` refusals: [`interop/sak/result-testnet.v6.json`](https://github.com/ALFA117/leash-orbit-mou/blob/main/interop/sak/result-testnet.v6.json).
- **Tests:** 121 contract tests (93 ours: 87 for channel-guard, 6 for pepe-account; 28 came with the vendored channel and factory) and 285 TypeScript tests, none skipped. CI runs them on every push.

## Path to mainnet and adoption

- Not on mainnet, and not before an audit. [docs/MAINNET.md](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/MAINNET.md) lists the steps: audit, a new guard for the known v6 gap, Circle's mainnet USDC, a factory behind a multisig, a keeper, a verified Registry name, a proposal to OpenZeppelin and pilots. No dates, no partners yet.
- Providers: [docs/SELL-PER-TOKEN.md](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/SELL-PER-TOKEN.md) runs our provider in front of any OpenAI-style model server and gets it paid per output token.
- Apps: `pnpm gateway` lets an app that uses the OpenAI SDK pay per token by changing its base URL.
- Wallets: channel-guard works with any OpenZeppelin smart account ([guide](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/USE-CHANNEL-GUARD.md)).

## How to run

```bash
pnpm llm           # optional, in another terminal: a free local model (brew install llama.cpp)
./scripts/run.sh   # then open http://localhost:8787
pnpm attacks       # in another terminal: the 11 attacks against your own deployment
```

Needs Node 22.12+ and pnpm. The first run deploys your own copy of every contract to testnet, so it also needs Stellar CLI 30+, Rust through rustup and curl; `run.sh` lists anything missing. Clean-up and every setting: [README, Run it](https://github.com/ALFA117/leash-orbit-mou#run-it).

## What is unfinished or mocked

- Testnet only, with Circle's testnet USDC. Not audited. No paying customers yet.
- With no model running, the provider streams mock text and labels it in every answer. The payments are real either way.
- The landing shows a recorded run; the full demo signs with testnet keys, so it runs on your machine. Only the try box talks to testnet live: it simulates, except one capped 0.01 USDC merchant payment you choose to send for real.
- The video was recorded on v5 (9 attacks); v6 is newer.
- The MPP SDK used is an unreleased commit, and our provider does not accept MPP payments yet.
- One known v6 gap: a hidden open that carries its own deposit moves no money but uses up Pepe's daily budget ([Honest notes](https://github.com/ALFA117/leash-orbit-mou#honest-notes)).
- The Registry name is `unverified/`; we have not asked for the verified namespace.

## Team

Solo: Edgar ([ALFA117](https://github.com/ALFA117)).

## AI use

Built by one person with an AI coding assistant (Claude, from Anthropic, through Claude Code); every non-merge commit says so. The product itself runs an open model, Qwen2.5-1.5B-Instruct, locally with llama.cpp. What the AI did and what Edgar did: [docs/AI-USE.md](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/AI-USE.md).
