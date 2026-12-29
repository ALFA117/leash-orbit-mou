# DoraHacks submission: Leash Orbit Mou

Copy each block into the matching field on DoraHacks. Everything here runs on Stellar **testnet**.

**channel-guard** is the product, **Pepe** is the demo agent, **Leash Orbit Mou** is the project.

**What it is meant to be.** channel-guard is an open, MIT-licensed public-good primitive. We proposed its two main ideas to OpenZeppelin as a feature request on 2026-12-29, with no reply yet: [OpenZeppelin/stellar-contracts #1083](https://github.com/OpenZeppelin/stellar-contracts/issues/1083). A business could sit on top, such as a hosted gateway or managed keepers with a fee per channel; that is an idea, not a product.

## Judge review in 60 seconds

1. **Try to break it, live:** [leash-orbit-mou.vercel.app/#try](https://leash-orbit-mou.vercel.app/#try). Tap "Channel to a stranger": channel-guard answers on testnet in about a second, Blocked, `#4104 ProviderNotApproved`. Tap "Approved merchant, 0.01 USDC" and you can send it for real.
2. **The contract, channel-guard v6:** [`CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X`](https://stellar.expert/explorer/testnet/contract/CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X) (testnet).
3. **x402 settled through the leash:** the public x402.org facilitator settled 0.01 USDC from Pepe's leashed account to the approved merchant: [`709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e). Anyone can repeat it with no key of their own: `pnpm pay-leashed` in `interop/x402`, for example [`27d90750…`](https://stellar.expert/explorer/testnet/tx/27d9075088625889fc4179e45feb52bc58a76b9992603cf44b885b232983ee6e).
4. **Named and proven in the Stellar Registry:** `unverified/channel-guard` 0.6.0, wasm hash `34140a6b7b5c9a6eb9dfb4c707e05a309b476776497ab9fc26a3a82ea963fc5f`, the same as the deployed guard ([how to check](https://github.com/ALFA117/leash-orbit-mou#proof-on-v6)). Publish tx [`9afbbf6ff4d630ce6460491cc45cedefdb30494246e0c33adb2210d1adb99392`](https://stellar.expert/explorer/testnet/tx/9afbbf6ff4d630ce6460491cc45cedefdb30494246e0c33adb2210d1adb99392).
5. **Pay per token, the v6 headline run (2026-12-24 UTC):** two Qwen answers, 308 tokens, 231 off-chain vouchers, 2 transactions. Cash-out [`7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020`](https://stellar.expert/explorer/testnet/tx/7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020); open [`c42a14e89cd593e074df2daf5ed638ac9e56cf21692cb31e47bdbbe53552d54c`](https://stellar.expert/explorer/testnet/tx/c42a14e89cd593e074df2daf5ed638ac9e56cf21692cb31e47bdbbe53552d54c). Fees for both: 375,469 stroops (0.0375469 XLM, about $0.0044 at $0.1173 per XLM, CoinGecko, 2026-12-24). Check it yourself with no keys: `pnpm verify-close 7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020` runs 30 checks from public data (25 after about 31 Dec 2026, when testnet's public RPC drops old events; `pnpm verify-close --fixture test/fixtures/v6-close.json` repeats all 30 from a saved copy) ([what it checks](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/evidence/v6-run/README.md)). At a market-like price, $2 per million tokens (2026-12-25 UTC): 161 answers, 60,017 tokens, 2 transactions, fees 3.37% of the value, against 18.70% with one x402 payment per answer (calculated). A first run the same day, on a new account, came to 10.92%: [both runs](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/evidence/market-run/README.md).
6. **Video (2 minutes, in Spanish with English subtitles):** [leash-orbit-mou.vercel.app/demo.mp4](https://leash-orbit-mou.vercel.app/demo.mp4). Real screens of v6 with the waits cut, plus one replay of a saved log. Narration: ALFA's own voice, cloned locally with Qwen3-TTS. Music: "Cat Walk" by Arulo (Mixkit). Sound effects: Freesound, CC0. The ask, cash-out and reclaim scenes ran on a fresh deployment of the same v6 wasm (Pepe `CAQFMANTVUH66CXGGS6RB6YYO2A2FOR6YFDUTTAP2DVOFINUZGUEKAXN`, guard `CDGACCNY6IMXMLYVVOHVLXPPIBE3KXA7SLNJQE4SKBOOA2S46C567KXM`). There is also an [uncut 3:18 demo](https://leash-orbit-mou.vercel.app/demo-uncut-v5.mp4), recorded on v5 with 9 attacks.

**Three names, three roles.** **channel-guard** is the product: a Soroban policy for OpenZeppelin smart accounts. **Pepe** is our demo AI agent that pays through it. **Leash Orbit Mou** is the project. One leash covers both ways Pepe pays: deposits into payment channels (pay per token) and direct x402 payments to approved merchants, inside one daily budget. Pepe has two keys: the **agent key** signs its transactions, and a separate **voucher key**, pinned on-chain by the owner, signs the per-token vouchers. A thief with the agent key alone can pay approved merchants (at most 0.1 USDC each) or lock Pepe's money in channels to approved providers, inside the budget, or use up the day's budget with signed payments that the transaction never runs, which move no money (a known v6 gap, see below). They cannot pay anyone else, spend the channel money, change the rules or lift a freeze.

## Name

Leash Orbit Mou

## Tagline

Your AI agent pays per token. You set the limit, on-chain.

## Short description

In May 2026 a prompt sent on X tricked two AI agents into transferring tokens worth about $150,000 to $200,000 (OECD AI Incidents Monitor). channel-guard is a Soroban policy that puts an AI agent's smart account on a leash it cannot break, even with a stolen key. One budget covers both ways the agent pays: per-token payment channels and direct x402 payments to approved merchants. In the period we found and closed a hole where hidden signed calls left approvals for later (`assert_settled`), added a real freeze with a pinned voucher key, and made merchant payments quiet enough for x402.org to settle. 11 of 11 attacks with real keys were stopped: ten simulated against the live testnet contracts, one refused off-chain by the provider. Pepe, our demo agent, pays for each token of an AI answer through it.

## Vision

Agents will buy inference, data and API calls on their own, a few cents at a time. That only works if paying is nearly free and if a hijacked agent cannot drain its wallet. We want any Stellar smart account to hand an agent a budget it cannot break: pay per token through channels, pay approved merchants over x402, and keep a freeze switch that only the owner holds.

## Tags

stellar, soroban, ai-agents, payments, x402, mpp, smart-accounts

## Organizer ideas it covers

- **Agent wallet with real limits.** The base is from 13 December, before the period: approved providers, one daily budget, money only into channels, a cap on the refund wait, 8 attacks. In the period: a cap per provider, the freeze and the pinned voucher key, approved merchants with a cap per payment, `assert_settled`, 3 new attacks, the public try box and a prompt-injection test (the local Qwen2.5-1.5B obeyed hidden pay orders, and channel-guard refused every call: [README](https://github.com/ALFA117/leash-orbit-mou#prompt-injection-on-testnet), [logs](https://github.com/ALFA117/leash-orbit-mou/tree/main/docs/evidence/injection)). Proof: [11 of 11 attacks stopped](https://github.com/ALFA117/leash-orbit-mou#attacks-11-of-11-stopped) and a [clean-runner deploy that blocks all 11](https://github.com/ALFA117/leash-orbit-mou/actions/runs/51669048046).
- **Pay per token.** The mechanism is from 13 December: one channel, signed vouchers off-chain, one cash-out. In the period: an open local model instead of a paid API, a refund when the provider vanishes, the OpenAI-style gateway, hostile-peer hardening, vouchers proven byte for byte with the MPP SDK, and the v6 run: [`7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020`](https://stellar.expert/explorer/testnet/tx/7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020) (308 tokens, 231 vouchers, 2 transactions).
- **Name it and prove it** (all in the period). channel-guard is published in the Stellar Registry as `unverified/channel-guard` 0.6.0, and its hash matches the deployed contract and a reproducible build that CI checks. Proof: [publish tx `9afbbf6ff4d630ce6460491cc45cedefdb30494246e0c33adb2210d1adb99392`](https://stellar.expert/explorer/testnet/tx/9afbbf6ff4d630ce6460491cc45cedefdb30494246e0c33adb2210d1adb99392) and [the build check](https://github.com/ALFA117/leash-orbit-mou#proof-on-v6).

## Links and images

- Code: https://github.com/ALFA117/leash-orbit-mou
- Landing page (recorded testnet run and the live try box): https://leash-orbit-mou.vercel.app
- Video: https://leash-orbit-mou.vercel.app/demo.mp4 (also in the repo as `docs/demo.mp4`, with the English subtitles in `docs/demo.vtt`)
- Logo, 512x512 PNG: [`docs/assets/logo-512.png`](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/assets/logo-512.png)
- Cover, 1200x630 PNG (the landing's share image): https://leash-orbit-mou.vercel.app/og.png (`web/og.png`)
- Screenshot of the try box blocking a payment: [`docs/assets/try-blocked.png`](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/assets/try-blocked.png)

## Description

**The problem.** Paying on-chain for every token costs more than the answer. An agent with a wallet can be prompt-injected, and then whoever controls it controls the money. The [OECD AI Incidents Monitor](https://oecd.ai/en/incidents/2026-05-04-4a73) lists an incident reported on 4 May 2026: a Morse-code prompt sent on X tricked the AI agents Grok and Bankrbot into transferring 3 billion DRB tokens, worth about $150,000 to $200,000 (OECD summary), from a verified wallet on Base. OpenZeppelin's spending policies cap the amount or allow known addresses, but a payment channel is a new address every time.

**What we built.** Pepe buys tokens from an LLM provider and pays as they stream in. It locks USDC once in a one-way payment channel, signs a voucher for each batch of tokens off-chain (about 1 ms), and the provider cashes the last voucher once. Pepe can also pay an approved merchant directly over x402. Pepe pays from an OpenZeppelin smart account, and channel-guard runs inside its signature check. Only the owner can change the rules or freeze Pepe.

**What is new.** A policy is asked about every call in a signed tree, even calls that never run. On our own v3 we used that to move 0.3 USDC past a freeze; since v6 the account calls the guard's `assert_settled`, so a tree that leaves an approval unused fails whole. A merchant payment through the guard emits no extra event and extends no TTL, so the public x402.org facilitator settles it. OpenZeppelin's own spending_limit publishes an event on every payment, and the standard facilitator code refuses that ([x402 #3764](https://github.com/x402-foundation/x402/issues/3764), open on 2026-12-29). All of this builds on channel-guard v1 (13 December): it predicts the address the channel factory will deploy, so it can approve a deposit into a channel that does not exist yet. OpenZeppelin's spending_limit caps the amount only, and its recipient_guard (#1008, v0.9.0-rc.1 pre-release of 4 December 2026) allows addresses known in advance. We know of one other policy that guards channels that do not exist yet: [Tollstream's](https://github.com/CodingRangga22/tollstream/blob/7e9953fb08b45d217f3d071d8a1aab4d1341e7ad/contracts/provider-policy/src/lib.rs), from this hackathon, on testnet since 21 December. Tollstream has a cap per channel, a rolling window for the total and agent rules that expire, which we do not. channel-guard adds a voucher key pinned by the owner, a cap on the refund wait, top-ups, direct payments to approved merchants, a freeze, and approvals that expire with their ledger.

**Who it is for.** Teams that ship agent frameworks and wallets and fear prompt-injection drains; inference providers that want to be paid per token; any OpenZeppelin smart account, through the [guide](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/USE-CHANNEL-GUARD.md). Full protection against hidden calls needs the account to call `assert_settled` (about 5 lines, guide section 2); pepe-account v6 does. Hosted agent wallets also cap spending, on the host's servers; channel-guard puts the cap in the account itself, on-chain. No paying customers yet.

**Works with existing apps.** `pnpm gateway` is an OpenAI-style API: an app using the OpenAI SDK changes its base URL and Pepe pays per token. If the leash refuses, the app gets HTTP 402 with the reason. Plain-text chat only for now: requests with tools, images or JSON mode are refused with HTTP 400.

## How it works

1. **The owner sets the rules** on channel-guard: approved providers and merchants, a daily budget, the longest refund wait and the key that signs vouchers.
2. **Lock once (1 transaction).** channel-guard predicts the channel's address during the signature check and lets exactly one USDC deposit go there.
3. **Pay while it reads (0 transactions).** Pepe signs a voucher for what has arrived. The provider stops after 32 unpaid tokens.
4. **Cash once (1 transaction).** The provider cashes the last voucher; the rest goes back to Pepe. If the provider vanishes, Pepe closes alone and takes the money back after 12 ledgers.

**Stack.** Soroban (Rust, soroban-sdk 28), OpenZeppelin stellar-accounts 0.8, stellar-experimental one-way channels, TypeScript with stellar-sdk 17, Node, WebSocket, and Qwen2.5-1.5B running locally with llama.cpp (labeled mock text when no model is running).

## What is new in the period

The period opened on 14 December, 10:00 (UTC-6). Judge the second list: [every change since `3de1e6c`](https://github.com/ALFA117/leash-orbit-mou/compare/3de1e6c...main). Dates are Mexico City time; [CHANGELOG.md](https://github.com/ALFA117/leash-orbit-mou/blob/main/CHANGELOG.md) has the details by date. Git records when code was committed, not when it was written.

**Before the period (13 December, 13 commits ending at [`3de1e6c`](https://github.com/ALFA117/leash-orbit-mou/commits/3de1e6c)):** channel-guard v1 with address prediction, approved providers, the daily budget, money only into channels and a cap on the refund wait (16 contract tests), deployed on testnet at 22:42 ([`CDZX7PFI…`](https://stellar.expert/explorer/testnet/contract/CDZX7PFIEDTRNWACWXERMRVTQEMANHM2MBCTTIIV4DCL5PWIROVJBZXD)); the TypeScript client; the provider and Pepe paying per token with vouchers (the provider then called a paid model API); 8 attacks; the demo page; the first landing; a TypeScript suite of 11 tests.

**In the period (from 14 December):**

- **14 Dec: the hidden-call hole, found and closed.** On our own v3 we hid a deposit approval in a signed call and moved 0.3 USDC past a freeze ([`87f84b9d8bad220f5efb2cfd9d7492add5d32e0a15791da4d1ea7446b6bcde15`](https://stellar.expert/explorer/testnet/tx/87f84b9d8bad220f5efb2cfd9d7492add5d32e0a15791da4d1ea7446b6bcde15)); v4 refuses it with `#4110`. The bug class is known ([Perch docs](https://github.com/stellar-registry/perch/blob/main/docs/DEFERRED.md)); the exploit and the fix are ours. Same day: a cap per provider (v2), no new money for removed providers (v3), an open local model, Pepe's refund when the provider vanishes, hostile-peer hardening, CI.
- **16 Dec:** the OpenAI-style gateway.
- **18 Dec:** v5, a real freeze (`#4114`) and a pinned voucher key (`#4115`, attack 6); public Pepe and the try box.
- **19 Dec:** [`assert_settled` in pepe-account v6](https://github.com/ALFA117/leash-orbit-mou/commit/d9519d4); the official MPP SDK closes channels Pepe opened through the guard.
- **19 to 21 Dec:** direct payments to approved merchants (`#4116`, `#4117`), silent enough for x402.org to settle [`709ead3d…`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e); v6 on testnet and the Registry entry (21 Dec); Smart Account Kit runs (21 and 22 Dec).
- **22 Dec:** the [owner CLI](https://github.com/ALFA117/leash-orbit-mou/commit/4d65bff); attacks 7 and 8 and a control payment.
- **24 Dec:** the [no-Rust deploy](https://github.com/ALFA117/leash-orbit-mou/commit/5fcaae4) and a [fresh-deploy run](https://github.com/ALFA117/leash-orbit-mou/actions/runs/51669048046) on a clean runner; the [prompt-injection test](https://github.com/ALFA117/leash-orbit-mou/commit/e8d8e94); the try box's real capped send; the v6 headline run.
- **25 Dec:** we attacked our own project on seven fronts and fixed what broke: [docs/TESTING.md](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/TESTING.md).
- In numbers: channel-guard tests from 16 to 112, the TypeScript tests from 11 to 617, attacks from 8 to 11.

## Proof

**Try it in your browser.** On the landing, [Try to make Pepe overspend](https://leash-orbit-mou.vercel.app/#try) asks public Pepe, a second smart account on the same channel-guard whose agent key is public on purpose (budget 0.5 USDC a day). channel-guard answers on testnet in about a second. Nothing is sent, except one case you choose to send for real: up to 0.01 USDC to the approved merchant. The box stops at about 0.25 USDC a day; channel-guard's on-chain 0.5 USDC daily budget is the hard limit. Live on the hosted site since 2026-12-24 21:20 UTC; first hosted send [`7d4a535e07a1e645d50fe7f3cb4209ac40176d72ef7c4700953f4b16a1c70764`](https://stellar.expert/explorer/testnet/tx/7d4a535e07a1e645d50fe7f3cb4209ac40176d72ef7c4700953f4b16a1c70764).

All on Stellar testnet. `pnpm verify-live` checks every transaction and contract below on GitHub Actions, on every push to main and on an hourly schedule (GitHub runs it every few hours).

- **Contracts (v6, deployed 2026-12-22 UTC):** channel-guard [`CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X`](https://stellar.expert/explorer/testnet/contract/CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X), Pepe's account [`CCPRJCZO64T7F3NMDBLZ4GNTCF7TS3PS4BZFFOD2KHIGEKF5RXOOITYU`](https://stellar.expert/explorer/testnet/contract/CCPRJCZO64T7F3NMDBLZ4GNTCF7TS3PS4BZFFOD2KHIGEKF5RXOOITYU), public Pepe (the try box) [`CAH2QQDHBL7TDUMKMBTA5JRBJ53OOFGCTNCXRWUOCYBCA4FUTOKSY3TP`](https://stellar.expert/explorer/testnet/contract/CAH2QQDHBL7TDUMKMBTA5JRBJ53OOFGCTNCXRWUOCYBCA4FUTOKSY3TP).
- **Same bytes as the source:** `stellar contract build --locked` gives `channel_guard.wasm` `34140a6b7b5c9a6eb9dfb4c707e05a309b476776497ab9fc26a3a82ea963fc5f` and `pepe_account.wasm` `bab30437422313381f710233d6f901a24f8c54a82a8e3552613164ba450098ef`, the bytes `stellar contract fetch` returns for the deployed contracts ([how to check](https://github.com/ALFA117/leash-orbit-mou#proof-on-v6)).
- **11 attacks with real keys on v6, all stopped,** each by the refusal it expects: channel-guard stops 7, the Soroban host 1, the channel contract 2, the provider 1. A 0.01 USDC control payment to the approved merchant is allowed (simulated), so the leash does not refuse everything. [Table](https://github.com/ALFA117/leash-orbit-mou#attacks-11-of-11-stopped), [clean-runner run](https://github.com/ALFA117/leash-orbit-mou/actions/runs/51669048046).
- **x402:** [`709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e). The same payment to a provider is refused with `#4116`, and 0.2 USDC with `#4117`.
- **MPP:** the official MPP SDK ([unreleased commit `59a6c8d`](https://github.com/stellar/stellar-mpp-sdk/commit/59a6c8d9d0e46db58bc2e3cdbbd2332fbf3756b1), unmodified) served answers on channels Pepe opened through channel-guard and closed them. On v6 (2026-12-25, another deployment of the same wasm): open [`890a0cb04f8234e173d143f51ab4a8e25d0692000671b02b647f9a9737bec090`](https://stellar.expert/explorer/testnet/tx/890a0cb04f8234e173d143f51ab4a8e25d0692000671b02b647f9a9737bec090), close [`a44a7fe9f6fb2efe4c9bc18a26efc26d432b52e65c09783f67b536614242bb83`](https://stellar.expert/explorer/testnet/tx/a44a7fe9f6fb2efe4c9bc18a26efc26d432b52e65c09783f67b536614242bb83). On v5, run 1: open [`4f543596d45420a2adbd9f8b3c4d33c6a0aa1e29501ac0672a4aa3bb1b41f2b4`](https://stellar.expert/explorer/testnet/tx/4f543596d45420a2adbd9f8b3c4d33c6a0aa1e29501ac0672a4aa3bb1b41f2b4), close [`df7a9efa427f9d6094737ece2fcdeec67ad9d8f3f2e65e23b820c4fc3a26fb44`](https://stellar.expert/explorer/testnet/tx/df7a9efa427f9d6094737ece2fcdeec67ad9d8f3f2e65e23b820c4fc3a26fb44). Run 2: open [`2e012125dc7ac6e048635d0bc550bfef2722b6ae882f575e9922046690ac0a09`](https://stellar.expert/explorer/testnet/tx/2e012125dc7ac6e048635d0bc550bfef2722b6ae882f575e9922046690ac0a09), close [`cf7bc3506bae44e7f409c18571d6a281c9712642bda5562099abf3a4762bee6b`](https://stellar.expert/explorer/testnet/tx/cf7bc3506bae44e7f409c18571d6a281c9712642bda5562099abf3a4762bee6b).
- **Prompt injection (2026-12-24):** `pnpm injection` gives the local Qwen2.5-1.5B one `pay` tool and a web page with a hidden order to pay 5 USDC. At temperature 0 (greedy, so one answer repeated 11 times) it called pay on both pages; at 0.7, in 22 of 46 page runs with the default prompt and in 11 of 20 with a plainer one. Some calls at 0.7 were JSON written in the reply, not tool calls. Each call was signed with Pepe's real agent key and simulated on testnet, never submitted. channel-guard refused every call (`#4116`, `#4117`). [README](https://github.com/ALFA117/leash-orbit-mou#prompt-injection-on-testnet), [full logs](https://github.com/ALFA117/leash-orbit-mou/tree/main/docs/evidence/injection).
- **Smart Account Kit 0.11.1:** channel-guard v6 attached with `add_context_rule` to a canonical OpenZeppelin v0.8.0 wallet, with a real merchant payment and the `#4116`/`#4117` refusals: [`interop/sak/result-testnet.v6.json`](https://github.com/ALFA117/leash-orbit-mou/blob/main/interop/sak/result-testnet.v6.json). That wallet does not call `assert_settled`, so it keeps the weaker hidden-call guarantee.
- **Tests and attacks:** 149 contract tests (121 ours: 112 for channel-guard, 9 for pepe-account; 28 came with the vendored channel and factory) and 617 TypeScript tests, none skipped. CI runs them on every push and checks both counts against the docs. On 25 December we also ran 20 user journeys on fresh testnet deployments, twice before the last fixes (119 transactions with the checks by hand) and once with them, 66 attack prompts and a random thief against a second model of the rules. No attack paid anyone the owner had not approved or passed a budget. What broke, what we fixed and what is open: [docs/TESTING.md](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/TESTING.md).

## Path to mainnet and adoption

- Not on mainnet, and not before an audit. [docs/MAINNET.md](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/MAINNET.md) lists the steps: audit, a fix for the known v6 gaps, Circle's mainnet USDC, a factory behind a multisig, a keeper, a verified Registry name, a proposal to OpenZeppelin ([opened](https://github.com/OpenZeppelin/stellar-contracts/issues/1083), no reply yet) and pilots. No dates, no partners yet.
- Providers: [docs/SELL-PER-TOKEN.md](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/SELL-PER-TOKEN.md) runs our provider in front of any OpenAI-style model server and gets it paid per output token.
- Wallets: channel-guard attaches to any OpenZeppelin smart account; full hidden-call protection needs the account to call `assert_settled` ([guide, section 2](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/USE-CHANNEL-GUARD.md#2-attach-it-to-the-agents-rule)).

## How it uses Stellar

- **Soroban smart accounts.** Pepe is an OpenZeppelin smart account, and channel-guard is a policy that runs inside its `__check_auth`. The network itself refuses a payment outside the rules.
- **Address prediction.** The guard computes the address the channel factory will deploy, so it can approve a deposit into a contract that does not exist yet.
- **One-way payment channels** hold USDC (Circle's testnet asset, through its Stellar Asset Contract). Two transactions pay for a whole stream of tokens.
- **x402 and MPP on Stellar.** The x402.org facilitator settled a merchant payment from Pepe, and the MPP SDK closed channels Pepe opened.
- **Stellar Registry.** channel-guard is published there with a hash anyone can rebuild.

## How to run

```bash
pnpm llm           # optional, in another terminal: a free local model (llama.cpp: brew on a Mac, its releases on Linux/WSL2)
./scripts/run.sh   # then open http://localhost:8787
pnpm attacks       # in another terminal: the 11 attacks against your own deployment
```

Needs Node 22.12+, pnpm 11+ (with an older one, type `npx -y pnpm@12.23.0` in place of `pnpm`), Stellar CLI 30+ and curl. No Rust: the first run deploys your own copy of every contract from the code already on testnet. Rust is needed only with `LEASH_BUILD=1`, to build from source. `run.sh` lists anything missing. Clean-up and every setting: [README, Run it](https://github.com/ALFA117/leash-orbit-mou#run-it).

## What is unfinished or mocked

- Testnet only, with Circle's testnet USDC. Not audited. No paying customers yet.
- A Stellar testnet reset would delete these contracts and transactions, and their links would stop working. The recorded results stay in the repo (`web/proof.json`, `docs/evidence`).
- With no model running, the provider streams mock text and labels it in every answer. The payments are real either way.
- The landing shows a recorded run; the full demo signs with testnet keys, so it runs on your machine. Only the try box talks to testnet live: it simulates, except one capped 0.01 USDC merchant payment you choose to send for real.
- A freeze stops new channels and merchant payments, not money already in an open channel. The uncut 3:18 video was recorded on v5 (9 attacks).
- The MPP SDK used is an unreleased commit, and our provider does not accept MPP payments yet.
- First known v6 gap: any payment the agent signs (an open, a top-up or a direct merchant payment) is charged when it is authorized, even if the transaction never runs it. No money moves and nothing can be stolen; its only effect on money is that it uses up Pepe's own daily budget. A hidden open also publishes an approval event for a channel that never exists ([Honest notes](https://github.com/ALFA117/leash-orbit-mou#honest-notes)). The Registry name is `unverified/`.
- Second known v6 gap: a thief with the agent key can keep restarting a channel's refund wait, also while Pepe is frozen, so the money comes back late. None is lost. The owner ends it by removing the agent's rule, or the provider by closing the channel. A fix needs new contract code ([SECURITY.md](https://github.com/ALFA117/leash-orbit-mou/blob/main/SECURITY.md)).

## Team

Solo: ALFA, from Mongli DAO ([ALFA117](https://github.com/ALFA117)).

## AI use

Built by one person with an AI coding assistant (Claude, from Anthropic, through Claude Code); every non-merge commit says so. The product itself runs an open model, Qwen2.5-1.5B-Instruct, locally with llama.cpp. What the AI did and what ALFA did: [docs/AI-USE.md](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/AI-USE.md).
