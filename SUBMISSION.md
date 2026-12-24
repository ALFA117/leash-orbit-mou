# DoraHacks submission: Leash Orbit Mou

Copy each block into the matching field on DoraHacks.

## Name

Leash Orbit Mou

## One-line pitch (tagline)

An AI agent that pays for every token it reads through Stellar payment channels, from a smart account whose on-chain leash it cannot cut, even with a stolen key.

## Links

- Code: https://github.com/ALFA117/leash-orbit-mou
- Landing page with the recorded testnet run: https://leash-orbit-mou.vercel.app
- Demo video (3:18, narrated; the demo part is uncut, on testnet): https://leash-orbit-mou.vercel.app/demo.mp4 (also `docs/demo.mp4`; upload it to YouTube if the form asks for a YouTube link)
- Run it: `./scripts/run.sh`, then open http://localhost:8787. The first run deploys your own copy to testnet; we tested it from a clean clone.

## Description

**The problem.** AI agents are starting to buy things on their own, starting with the AI inference they run on. Two things are missing. Paying per token needs payments that are fast and nearly free, and one on-chain transaction per token is neither. And the agent's key is the weakest point: one prompt injection, and whoever controls the agent controls the wallet.

**Who it is for.** People who run agents that buy inference, data or API calls and want a hard limit on what a stolen key can do. Providers that sell by usage and want to be paid while they stream. And Stellar developers: channel-guard works with any OpenZeppelin smart account. We have not tested it with paying customers yet.

**What we built.** Pepe is an AI agent that buys LLM tokens and pays for each one as it streams in.

- **Pay per token at network speed.** Pepe locks USDC once in a one-way payment channel. For every batch of tokens it signs a voucher for exactly what it received, off-chain, in about 1 ms. The provider cashes the last voucher once. In the recorded run, with a real open model, 176 tokens took 143 vouchers and two transactions.
- **An on-chain leash: channel-guard.** Pepe pays from an OpenZeppelin smart account. Our own Soroban policy, channel-guard, runs inside `__check_auth`. Even with Pepe's key, an attacker can only open a channel to a provider the owner approved, in USDC, within a daily budget, and with a short refund wait, or (since v6) pay a merchant the owner approved directly, up to a cap per payment and inside the same budget. Any other payment is refused by the contract.
- **The owner stays in charge.** Only the owner's key can change the allowlist or the budget. During the submission period we added a second provider approved by the owner. Pepe pays both from one daily budget.
- **No hostage money, and fair to both sides.** Pepe can close a channel alone. The provider gets 12 ledgers to cash Pepe's last voucher, and our provider watches for this and cashes it automatically. If the provider vanished, Pepe takes everything back after the wait.
- **Works with apps that already exist.** `pnpm gateway` is an OpenAI-style API: an app using the OpenAI SDK changes its base URL, and Pepe pays per token inside the on-chain limits. The channel refills itself within the daily budget. If the leash refuses (it acts when Pepe needs a new channel or a top-up), the app gets HTTP 402 with the reason.
- **The owner holds the leash.** From the demo page the owner's key changes the daily limit on-chain, or caps one provider's share of it. The same calls signed with Pepe's key are refused. One button freezes Pepe in an emergency.

**What is new.** Stellar already has x402 and MPP for agent payments, and OpenZeppelin has spending policies. Those policies check transfers to addresses known in advance, and every payment channel is a new address. As far as we know, channel-guard is the first policy that guards channels that do not exist yet: it lets an owner hand an agent payment channels and direct payments with approved providers and merchants, budgets and an emergency stop enforced on-chain.

**It works with what Stellar already has (testnet).**

- **Stellar Registry:** channel-guard v6 is published on testnet as `unverified/channel-guard` 0.6.0, with the same wasm hash as the deployed guard (34140a6b…, tx 9afbbf6ff4d630ce6460491cc45cedefdb30494246e0c33adb2210d1adb99392).
- **x402:** the public x402.org facilitator verified and settled a 0.01 USDC payment from Pepe's leashed account to the approved merchant (tx 709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e). The same payment to a provider is refused with #4116, and 0.2 USDC with #4117.
- **MPP:** the official MPP SDK (unreleased commit 59a6c8d, unmodified) served answers on a channel Pepe opened through channel-guard and closed it, in two runs (open 4f543596…, close df7a9efa…; open 2e012125…, close cf7bc350…).
- **Smart Account Kit:** channel-guard v6 attached with `add_context_rule` to a wallet running the canonical OpenZeppelin v0.8.0 wasm, deployed and signed with Smart Account Kit 0.11.1, including a real direct payment to a merchant and the #4116/#4117 refusals; the hashes are in `interop/sak/result-testnet.v6.json` (the earlier v5 run: `interop/sak/result-testnet.json`).

**We broke it ourselves first.** Smart account policies also see calls that were signed but never made. We used that to move 0.3 USDC on testnet while Pepe was frozen on v3 (tx 87f84b9d8bad220f5efb2cfd9d7492add5d32e0a15791da4d1ea7446b6bcde15). The same attack on v4 is refused. In v6 Pepe's account also asks the guard, after every signature check, whether an approval is still unused, so a signed call tree that hides a deposit fails whole.

**Why it is hard.** channel-guard authorizes a contract that does not exist yet. It predicts the address the channel factory will deploy, and pins the constructor and the single USDC transfer to it. The smart account's auth payloads are signed from JavaScript with stellar-sdk 17. The voucher commitment is built and signed locally instead of with an RPC simulation per payment: about 1 ms instead of about 400 ms. And because a policy failure inside `__check_auth` normally surfaces only as a generic auth error, we read the diagnostic events to show the real guard error for each attack.

**Proof, all on Stellar testnet.**

- The payments on the landing page link to their transactions on stellar.expert. Blocked attempts are refused before they reach the ledger, so they have none.
- Contracts on testnet now (v6, 2026-12-22 UTC): channel-guard CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X, Pepe's account CCPRJCZO64T7F3NMDBLZ4GNTCF7TS3PS4BZFFOD2KHIGEKF5RXOOITYU, public Pepe CAH2QQDHBL7TDUMKMBTA5JRBJ53OOFGCTNCXRWUOCYBCA4FUTOKSY3TP. The built `channel_guard.wasm` (SHA-256 34140a6b…) and `pepe_account.wasm` (bab30437…) are the same bytes as the deployed ones. Earlier versions (v1 to v5) and their transactions stay on testnet.
- 11 attacks run with real keys on v6: paying an unapproved provider, overspending, sending money directly (#4116), a long refund wait, the agent rewriting its own leash, a thief opening a channel whose payments it signs itself, a merchant payment over max_payment (#4117), a channel open hidden in another signature (#4110), a forged voucher, a replayed voucher, and not paying. All 11 are stopped: 10 by the contracts, and the last one by the provider, which cuts the stream at 32 unpaid tokens. Each attack names the refusal it expects; any other refusal is not counted as blocked. A control payment of 0.01 USDC to the approved merchant, simulated only, is allowed, so the leash is not just refusing everything. One known v6 gap (a hidden open that carries its own deposit moves no money but uses up budget) is described in the README's Honest notes.
- Tests: 121 contract tests (87 for channel-guard, with real authorization trees, including a seeded random sequence; a stand-in verifier accepts the signatures there, and the real Ed25519 verifier runs on testnet) and 214 TypeScript tests (none skipped). CI runs them on every push, with lint and the offline tests of the three interop packages (x402's 4 live simulations run in a job that does not block the run); `pnpm smoke` checks the live landing and testnet.

**Stack.** Soroban (Rust, soroban-sdk 28), OpenZeppelin stellar-accounts 0.8, stellar-experimental one-way channels, TypeScript with stellar-sdk 17, Node, WebSocket, and Qwen2.5 as the LLM, an open model running locally with llama.cpp (labeled mock text when no model is running).

**Try it in your browser.** On the landing, [Try to make Pepe overspend](https://leash-orbit-mou.vercel.app/#try): a second smart account on the same channel-guard, whose agent key is public on purpose and holds 1,000 testnet USDC. Pick a receiver and an amount, and channel-guard answers on testnet in about a second. Nothing is sent.

## What was built during the submission period

The work began on 2026-12-13, before the period opened. [CHANGELOG.md](CHANGELOG.md) lists every change with its date, so nothing is hidden. Built inside the period, from 2026-12-14:

- reclaim without the provider: close, the 12-ledger wait and the refund, all on testnet;
- the second provider approved by the owner, paid from the shared budget, with its own vouchers;
- the provider's watcher, which cashes the last voucher when Pepe closes alone (fair to both sides);
- owner controls on the page: the owner's key changes the daily limit and Pepe's key is refused;
- channel-guard v2, deployed to testnet: a daily limit per provider (`set_provider_limit`, error `#4112`), with 6 new contract tests;
- channel-guard v3: we found and fixed a hole in our own policy. A provider removed by the owner could still receive top-ups in an open channel. Now it is refused (`#4104`), with 2 new contract tests and a testnet proof (`pnpm prove-revoke`);
- channel-guard v4: we attacked our own policy and got past the freeze on testnet, with a deposit approval hidden in a signed call. v4 refuses it. Both runs are on-chain, with 4 new contract tests;
- provider and agent rewritten to survive a hostile peer (garbage messages, fake channels, free credit, lost vouchers), and one secrets file per role;
- an OpenAI-style API paid by Pepe, so existing apps can use it by changing one line, tested with the official OpenAI SDK and on testnet;
- 203 more TypeScript tests than on 13 December (214 in total) and 77 more contract tests (121 in total);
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

## Honest notes

- Testnet only, with Circle's testnet USDC. Not audited.
- The MPP SDK used is an unreleased commit, and our own provider does not accept MPP payments yet.
- With no model running, the provider streams mock text and says so in every answer. The payments are real either way.
- The live demo signs with testnet keys, so it runs on your machine. The landing page shows a recorded run instead of a live one.
- Built by one person with an AI coding assistant (Claude, from Anthropic, through Claude Code); every commit says so. The product itself runs an open model locally. Details: https://github.com/ALFA117/leash-orbit-mou/blob/main/docs/AI-USE.md
- Every transaction and contract we link to is checked every hour on GitHub Actions (`pnpm verify-live`).
