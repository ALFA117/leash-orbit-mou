# DoraHacks submission: Leash Orbit Mou

Copy each block into the matching field on DoraHacks.

## Name

Leash Orbit Mou

## One-line pitch (tagline)

An AI agent that pays for every word (token) of an AI answer through Stellar payment channels, from a smart account whose on-chain leash it cannot cut, even with a stolen key.

## Links

- Code: https://github.com/ALFA117/leash-orbit-mou
- Landing page with the recorded testnet run: https://leash-orbit-mou.vercel.app
- Demo video (3:18, narrated; the demo part is uncut, on testnet): https://leash-orbit-mou.vercel.app/demo.mp4 (also `docs/demo.mp4`; upload it to YouTube if the form asks for a YouTube link). Recorded on v5 (9 attacks); v6 adds merchant payments and two attacks, see the proof below.
- What to judge: channel-guard v1 (address prediction, approved providers, daily budget, money only into channels, a cap on the refund wait) was written on 13 December, the day before the period opened; judge v2 to v6: https://github.com/ALFA117/leash-orbit-mou/compare/3de1e6c...main (`3de1e6c` is the last commit before the period).
- Run it: `./scripts/run.sh`, then open http://localhost:8787. The first run deploys your own copy to testnet; we tested it from a clean clone.

## Description

**The problem.** AI agents are starting to buy things on their own, starting with the AI inference they run on. Two things are missing. Paying per token needs payments that are fast and nearly free, and one on-chain transaction per token is neither. And the agent's key is the weakest point: one prompt injection, and whoever controls the agent controls the wallet.

**Who it is for.** People who run agents that buy inference, data or API calls and want a hard limit on what a stolen key can do. Providers that sell by usage and want to be paid while they stream. And Stellar developers: channel-guard works with any OpenZeppelin smart account. We have not tested it with paying customers yet.

**What we built.** Pepe is an AI agent that buys LLM tokens and pays for each one as it streams in.

- **Pay per token at network speed.** Pepe locks USDC once in a one-way payment channel. For every batch of tokens it signs a voucher for exactly what it received, off-chain, in about 1 ms. The provider cashes the last voucher once. In the v6 run of 2026-12-24 (UTC), with a real open model, 308 tokens took 231 vouchers and two transactions: open [`c42a14e8…`](https://stellar.expert/explorer/testnet/tx/c42a14e89cd593e074df2daf5ed638ac9e56cf21692cb31e47bdbbe53552d54c), cash [`7c27ec1b…`](https://stellar.expert/explorer/testnet/tx/7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020).
- **An on-chain leash: channel-guard.** Pepe pays from an OpenZeppelin smart account. Our own Soroban policy, channel-guard, runs inside `__check_auth`. Even with Pepe's key, an attacker can only open a channel to a provider the owner approved, in USDC, within a daily budget, and with a short refund wait, or (since v6) pay a merchant the owner approved directly, up to a cap per payment and inside the same budget. Any other payment is refused by the contract.
- **The owner stays in charge.** Only the owner's key can change the allowlist or the budget. During the submission period we added a second provider approved by the owner. Pepe pays both from one daily budget.
- **No hostage money, and fair to both sides.** Pepe can close a channel alone. The provider gets 12 ledgers to cash Pepe's last voucher, and our provider watches for this and cashes it automatically. If the provider vanished, Pepe takes everything back after the wait.
- **Works with apps that already exist.** `pnpm gateway` is an OpenAI-style API: an app using the OpenAI SDK changes its base URL, and Pepe pays per token inside the on-chain limits. The channel refills itself within the daily budget. If the leash refuses (it acts when Pepe needs a new channel or a top-up), the app gets HTTP 402 with the reason.
- **The owner holds the leash.** From the demo page the owner's key changes the daily limit on-chain, or caps one provider's share of it. The same calls signed with Pepe's key are refused. One button freezes Pepe in an emergency.

**What is new.** channel-guard v1 (address prediction, approved providers, daily budget, money only into channels, a cap on the refund wait) was written on 13 December, the day before the period opened. What we ask you to judge is v2 to v6, built from 14 December:

- **The hidden-call hole, found and closed.** Smart account policies also see calls that are signed but never made. This is a known class of Soroban policy bug (the Perch recovery docs describe it for their own policy). We exploited it on our own v3 to move 0.3 USDC on testnet while Pepe was frozen (tx 87f84b9d8bad220f5efb2cfd9d7492add5d32e0a15791da4d1ea7446b6bcde15), and v4 refuses the same attack with #4110 (14 Dec).
- **assert_settled in pepe-account v6.** After the OpenZeppelin checks, Pepe's account asks the guard whether an approval is still unused, so a signed call tree that hides a deposit approval fails whole (19 Dec).
- **Direct payments to approved merchants**, up to max_payment each and inside the same daily budget, where the guard publishes no event, writes no new entry and extends no TTL, so the public x402.org facilitator verified and settled one (19 to 21 Dec).
- **A real freeze and a pinned voucher key** (v5, #4114 and #4115): a thief with only Pepe's agent key cannot spend the budget on answers for itself (18 Dec).
- **The owner CLI** (`pnpm run owner`), which loads only the owner's file, run on testnet (22 Dec).
- **The Stellar Registry, Smart Account Kit and the MPP SDK** (below, 19 to 22 Dec).

Why it matters: Stellar already has x402 and MPP for agent payments. OpenZeppelin's spending_limit caps the amount only, and its recipient_guard (#1008, in the v0.9.0-rc.1 pre-release of 4 December 2026, not yet in a stable release or on crates.io) allows transfers to addresses known in advance. Every payment channel is a new address. As far as we know, channel-guard is the first policy that guards channels that do not exist yet, so an owner can hand an agent payment channels and direct payments with approved providers and merchants, budgets and an emergency stop enforced on-chain.

**It works with what Stellar already has (testnet).**

- **Stellar Registry:** channel-guard v6 is published on testnet as `unverified/channel-guard` 0.6.0, with the same wasm hash as the deployed guard (34140a6b…, tx 9afbbf6ff4d630ce6460491cc45cedefdb30494246e0c33adb2210d1adb99392).
- **x402:** the public x402.org facilitator verified and settled a 0.01 USDC payment from Pepe's leashed account to the approved merchant (tx 709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e). The same payment to a provider is refused with #4116, and 0.2 USDC with #4117.
- **MPP:** the official MPP SDK (unreleased commit 59a6c8d, unmodified) served answers on a channel Pepe opened through channel-guard and closed it, in two runs (open 4f543596…, close df7a9efa…; open 2e012125…, close cf7bc350…).
- **Smart Account Kit:** channel-guard v6 attached with `add_context_rule` to a wallet running the canonical OpenZeppelin v0.8.0 wasm, deployed and signed with Smart Account Kit 0.11.1, including a real direct payment to a merchant and the #4116/#4117 refusals; the hashes are in `interop/sak/result-testnet.v6.json` (the earlier v5 run: `interop/sak/result-testnet.json`).

**Why it is hard.** Three things. First, channel-guard authorizes a contract that does not exist yet: it predicts the address the channel factory will deploy and pins the constructor and the single USDC transfer to it (v1). Second, a policy is asked about calls that never run and cannot see whether its approval was used, so since v6 the account calls assert_settled at the end of `__check_auth` and a tree with an unused approval fails whole. Third, x402 facilitators refuse a payment whose simulation emits any event other than the token's transfer, and cap the fee, so on a direct payment the guard publishes no event, writes no new entry and extends no TTL (simulated fee 19,823 stroops). Not new, and said so: Pepe builds voucher commitments locally, as the MPP SDK's main branch also does since #64 (unreleased; npm 0.7.1 still simulates each one).

**Proof, all on Stellar testnet.**

- The payments on the landing page link to their transactions on stellar.expert. Blocked attempts are refused before they reach the ledger, so they have none.
- Contracts on testnet now (v6, 2026-12-22 UTC): channel-guard CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X, Pepe's account CCPRJCZO64T7F3NMDBLZ4GNTCF7TS3PS4BZFFOD2KHIGEKF5RXOOITYU, public Pepe CAH2QQDHBL7TDUMKMBTA5JRBJ53OOFGCTNCXRWUOCYBCA4FUTOKSY3TP. The built `channel_guard.wasm` (SHA-256 34140a6b…) and `pepe_account.wasm` (bab30437…) are the same bytes as the deployed ones. Earlier versions (v1 to v5) and their transactions stay on testnet.
- 11 attacks run with real keys on v6: paying an unapproved provider, overspending, sending money directly (#4116), a long refund wait, the agent rewriting its own leash, a thief opening a channel whose payments it signs itself, a merchant payment over max_payment (#4117), a channel open hidden in another signature (#4110), a forged voucher, a replayed voucher, and not paying. All 11 are stopped, but not all by channel-guard: channel-guard stops 7 (attacks 1 to 4 and 6 to 8, attack 8 through pepe-account's assert_settled call), the Soroban host 1 (the agent rewriting its own leash: contract re-entry), the channel contract 2 (the forged and the replayed voucher), and the provider 1 (not paying: it cuts the stream at 32 unpaid tokens). Each attack names the refusal it expects; any other refusal is not counted as blocked. A control payment of 0.01 USDC to the approved merchant, simulated only, is allowed, so the leash is not just refusing everything. One known v6 gap (a hidden open that carries its own deposit moves no money but uses up budget) is described in the README's Honest notes.
- Tests: 121 contract tests, 93 of them ours (87 for channel-guard, with real authorization trees, including a seeded random sequence; a stand-in verifier accepts the signatures there, and the real Ed25519 verifier runs on testnet; 6 for pepe-account) plus 28 that came with the vendored channel and factory, and 259 TypeScript tests (none skipped). CI runs them on every push, with lint and the offline tests of the three interop packages (x402's 4 live simulations run in a job that does not block the run); `pnpm smoke` checks the live landing and testnet.

**Stack.** Soroban (Rust, soroban-sdk 28), OpenZeppelin stellar-accounts 0.8, stellar-experimental one-way channels, TypeScript with stellar-sdk 17, Node, WebSocket, and Qwen2.5 as the LLM, an open model running locally with llama.cpp (labeled mock text when no model is running).

**Try it in your browser.** On the landing, [Try to make Pepe overspend](https://leash-orbit-mou.vercel.app/#try): a second smart account on the same channel-guard, whose agent key is public on purpose and holds 1,000 testnet USDC. Pick a receiver and an amount, and channel-guard answers on testnet in about a second. Nothing is sent, except one case you choose to send for real: up to 0.01 USDC to the approved merchant, capped at 0.25 USDC a day, with its transaction hash. That real send was tested on testnet from a local run of the same function (two hashes in [docs/OPERATIONS.md](docs/OPERATIONS.md#the-attacks-and-the-try-it-box-in-full)); the hosted site gets it with its next deploy, and `pnpm smoke` checks whether it offers it.

## What was built during the submission period

channel-guard v1 (address prediction, approved providers, daily budget, money only into channels, a cap on the refund wait) was written on 2026-12-13, the day before the period opened; judge v2 to v6: https://github.com/ALFA117/leash-orbit-mou/compare/3de1e6c...main. [CHANGELOG.md](CHANGELOG.md) lists every change with its date, so nothing is hidden. Built inside the period, from 2026-12-14 (channel-guard from 16 to 87 contract tests, TypeScript from 11 to 259 tests):

- reclaim without the provider: close, the 12-ledger wait and the refund, all on testnet;
- the second provider approved by the owner, paid from the shared budget, with its own vouchers;
- the provider's watcher, which cashes the last voucher when Pepe closes alone (fair to both sides);
- owner controls on the page: the owner's key changes the daily limit and Pepe's key is refused;
- channel-guard v2, deployed to testnet: a daily limit per provider (`set_provider_limit`, error `#4112`), with 6 new contract tests;
- channel-guard v3: we found and fixed a hole in our own policy. A provider removed by the owner could still receive top-ups in an open channel. Now it is refused (`#4104`), with 2 new contract tests and a testnet proof (`pnpm prove-revoke`);
- channel-guard v4: we attacked our own policy and got past the freeze on testnet, with a deposit approval hidden in a signed call. v4 refuses it. Both runs are on-chain, with 4 new contract tests;
- provider and agent rewritten to survive a hostile peer (garbage messages, fake channels, free credit, lost vouchers), and one secrets file per role;
- an OpenAI-style API paid by Pepe, so existing apps can use it by changing one line, tested with the official OpenAI SDK and on testnet;
- 248 more TypeScript tests than on 13 December (259 in total) and 77 more contract tests of ours (71 for channel-guard, 6 for pepe-account; 93 of ours in total, plus the 28 vendored channel and factory tests);
- an open model that runs locally, free and with no account, in place of a paid API;
- an emergency stop: the owner freezes Pepe with one button, Pepe cannot lift it, and it can still recover its money;
- a guide to use channel-guard in any OpenZeppelin smart account (`docs/USE-CHANNEL-GUARD.md`);
- one-command run verified from a clean clone, with a fix for Rust not being on PATH;
- channel-guard v5: a real freeze flag (#4114) and a pinned voucher key (#4115), with a ninth attack;
- channel-guard v6 and pepe-account v6: direct payments to approved merchants (#4116, #4117), approvals settled inside the signed tree, owner setters `set_terms` and `set_merchants`, a permissionless `keep_alive`;
- runs with x402, the MPP SDK and Smart Account Kit on testnet (`interop/`);
- a new attack run on v6 with two new attacks (#4117, hidden open #4110), 11 of 11 blocked, and a control payment allowed;
- CI on GitHub Actions;
- security hardening of the demo server: localhost only, plus Host and Origin checks;
- the flow diagram, the recorded proof on the landing page, and the demo video.

## Path to mainnet and adoption

- Not on mainnet, and not before an audit. [docs/MAINNET.md](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/MAINNET.md) lists the steps: audit scope, a new guard for the known v6 gap, Circle's mainnet USDC, a factory behind a multisig, a `keep_alive` keeper, a rolling budget window, a verified Registry name, a proposal to OpenZeppelin and pilots through the gateway. No dates, no partners yet.
- Providers: [docs/SELL-PER-TOKEN.md](https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/SELL-PER-TOKEN.md) runs our provider in front of any OpenAI-style model server (`LLM_BASE_URL`), paid per output token, at most about 32 unpaid output tokens per channel. Prompts are not paid, so it fits a local or cheap model.
- Indexers: `channel_approved` alone does not prove a channel exists on v6; confirm the channel contract and its `open` event.

## Honest notes

- Testnet only, with Circle's testnet USDC. Not audited.
- The MPP SDK used is an unreleased commit, and our own provider does not accept MPP payments yet.
- With no model running, the provider streams mock text and says so in every answer. The payments are real either way.
- The live demo signs with testnet keys, so it runs on your machine. The landing page shows a recorded run instead of a live one.
- Built by one person with an AI coding assistant (Claude, from Anthropic, through Claude Code); every non-merge commit says so. The product itself runs an open model locally. Details: https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/AI-USE.md
- Every transaction and contract we link to is checked by `pnpm verify-live` on GitHub Actions: scheduled hourly, which GitHub runs every few hours, and on every push to main.
