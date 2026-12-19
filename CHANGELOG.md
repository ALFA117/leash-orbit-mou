# Changelog

Dates are Mexico City time (UTC-6). The Stellar Hacks: Full Orbit submission period opened on 2026-12-14 at 10:00. Every entry links to its commits, so judges can see what was built when.

## During the submission period

### 2026-12-18

- **channel-guard v5, redeployed on testnet** (new guard, account and public Pepe; v4 stays on testnet as history):
  - **A real freeze.** The emergency stop is now its own flag (`set_frozen`, error `#4114 Frozen`) instead of an empty provider list. Approving a provider while frozen no longer unfreezes Pepe by accident, and unfreezing no longer depends on a list saved in a local file.
  - **The owner pins the payment key.** `GuardParams` has a `commitment_key`; a channel opened for any other voucher key is refused (`#4115 CommitmentKeyNotApproved`). The key lives in its own file, so a thief with only Pepe's agent key cannot spend the budget on answers for itself. The owner can rotate it (`set_commitment_key`).
  - New attack 6 (a thief's own payment key), 9 of 9 blocked. 65 contract tests (37 for channel-guard), 51 TypeScript tests.
  - Freeze, blocked open, close and unfreeze recorded on testnet; the try-it box can try a thief's payment key.
  - **Video re-recorded on v5** (3:18, narrated, the demo part uncut): 9 of 9 attacks blocked, and the freeze refusing a new channel with `#4114 Frozen`. Same intro and voice; the changed lines were re-voiced.

### 2026-12-17

- **New look, chosen from three drawn options:** black and yellow, the Figtree type family, and a new logo (a planet with a ring and a moon: the owner, the leash and Pepe). The landing opens with the message and the demo video right under it. Same data, same transactions.
- New share image and icons.
- `pnpm verify-live` checks that the landing, the video and every transaction and contract linked in the docs exist on testnet; GitHub Actions runs it every hour. `docs/AI-USE.md` says how AI was used. SECURITY, CONTRIBUTING and a code of conduct.
- **Narrated video (2026-12-18):** a 12-second intro on the problem, then the same uncut testnet recording with a voiceover (3:08). The voice is synthetic, made locally with the open model Qwen3-TTS; captions in `docs/demo.vtt`.
- **Try it in the browser (2026-12-18):** a second smart account, *public Pepe*, on the same channel-guard, with its agent key published on purpose and 1,000 testnet USDC. The landing's new box signs any payment you pick with that key and simulates it on testnet through a Vercel function that holds no secret. Checked every hour by `pnpm verify-live`.
- **Fixes from a judge-style audit of 20 use cases:**
  - The demo server also refuses cross-site requests that send no `Origin` (an `<img>` pointing at `/api/reclaim`), using `Sec-Fetch-Site`.
  - Pepe refuses a provider that asks more than the list price per token, before paying anything.
  - The gateway counts what a cancelled answer already paid for.
  - `run.sh` checks Node, the Stellar CLI and the Rust target up front; deploy steps show the CLI's real error when they fail.
  - Claims tightened: signing speed, when HTTP 402 happens, what the contract tests sign with. New honest note on what a stolen key can still do.
- Video re-recorded on testnet with the new design (2:56, uncut). The example questions now ask for two short sentences, so the small model has less room to get facts wrong.

### 2026-12-16

- **New logo and a full redesign** of the landing and the demo page: one type family, one accent color, one main button per screen, and one idea per section. Same data, same transactions.
- **An OpenAI-style API paid by Pepe** (`pnpm gateway`, `pnpm example`). Existing apps change their base URL and pay per token on Stellar, inside channel-guard's limits. Streaming, conversations, HTTP 402 when the leash refuses, local only. On testnet: open [`24c89d68…`](https://stellar.expert/explorer/testnet/tx/24c89d687f886b02aec437829a5a4a311ab81c92051e95d9ef01ab2e27e3d298), automatic top-up [`c7683c60…`](https://stellar.expert/explorer/testnet/tx/c7683c600f21697354ca816527103aca61921ec656608565156f202f22af8eae), close [`1ef18c39…`](https://stellar.expert/explorer/testnet/tx/1ef18c39c38ffb09a3f2c736e5f56444952d49c4f0feef8c7edcf5d64f8cdf32).
- **Pepe tops up its channel** when too little is left for the next answer, within the same daily budget.
- **Fix:** cancelled answers could leave small debts until the provider stopped serving the channel. Both sides are corrected.
- The protocol carries whole conversations, and says when an answer was cut at its maximum.
- Video re-recorded (2:57, uncut, with the new design): an app written with the OpenAI SDK gets an answer and Pepe pays for it.
- 8 new TypeScript tests (49 in total), using the official OpenAI SDK.
- The 8 attacks were run again on this version: 8 of 8 blocked.

### 2026-12-14

- **Reclaim when the provider vanishes.** `Pepe.reclaim()` starts the close from Pepe's smart account, waits out the refund period (12 ledgers, about a minute) so the provider can still cash Pepe's last voucher, then takes the rest back. channel-guard lets both calls through only on channels it saw Pepe open. Available as `pnpm reclaim`, as `GET /api/reclaim` (server-sent events), and as a button in the leash block of the demo page. Run on testnet: close_start [`41bc8cdf…`](https://stellar.expert/explorer/testnet/tx/41bc8cdf7331807e7ee29df1e9a6f1021edf8f9d3f8c6d122e7bc93977e24279), refund [`2fa331ec…`](https://stellar.expert/explorer/testnet/tx/2fa331ec156a4171cd9a44c88868226e5e24bb71f18359c69db5f14be5536daa), 0.5 USDC back to Pepe.
- **The landing shows the recorded reclaim** next to the recorded payment run and attacks.
- **CI on GitHub Actions:** contract tests (the channel and factory compile to wasm first, because the channel-guard tests import them) plus the TypeScript typecheck and tests, on every push and pull request.
- pnpm version pinned in `package.json` so CI installs the same lockfile.
- **A second provider, approved by the owner.** `pnpm approve-provider` creates a testnet provider and has the owner's key (rule 0) add it with `set_providers` ([`c625d770…`](https://stellar.expert/explorer/testnet/tx/c625d77015e062e2e64397a35fca536a37f513193daa5de290ccc61b8535f556)). The demo page gets a provider picker; each provider keeps its own vouchers, close and reclaim. Pepe paid Provider B 162 tokens from the same daily budget (2 to 2.5 of 5 USDC): open [`709cf424…`](https://stellar.expert/explorer/testnet/tx/709cf424212eecda4b364acc39f8b3d24d0cf22d40e50b1c6ba6064391f17789), settle [`2f492d43…`](https://stellar.expert/explorer/testnet/tx/2f492d434793f4c7b4db3b969b9f5a4c7f5eedd435156d3aee7ebe62b904d781).
- The 8 attacks were run again against testnet: still 8 of 8 blocked.
- **Security:** the demo server listens on `127.0.0.1` only and refuses other sites (Origin check) and DNS rebinding (Host check), WebSocket included. Server-side cap on question length.
- README: sequence diagram of the whole flow; the new testnet transactions.
- **Demo video** (`docs/demo.mp4`): a screen recording of the live demo on testnet with captions, also on the landing page. Re-recorded the same day (2:18, uncut, on v3) to show the owner controls, the fair close and the per-provider limit. After recording, the owner's key set the limit back to 5 USDC ([`b11738b8…`](https://stellar.expert/explorer/testnet/tx/b11738b826d06a5179162422cf1ec77a998fa01178f4d983ebb6d069ee8b7945)).
- `SUBMISSION.md` with the DoraHacks text.
- **Fair close.** Each provider watches its channels and cashes the last voucher when Pepe starts a close. On testnet: 120 tokens, the provider cashed 0.012 USDC two ledgers after `close_start`, and the same close returned 0.488 to Pepe ([`722af75c…`](https://stellar.expert/explorer/testnet/tx/722af75c6d85fa837d607d35b22b2f6beea30ddd94b8ecad870ebf427f142d66)). Pepe's reclaim stops waiting as soon as the channel is empty.
- **Owner controls on the demo page.** The owner's key changes the daily limit on-chain: 6 USDC ([`bacde5f3…`](https://stellar.expert/explorer/testnet/tx/bacde5f31e16142cccda8c85db0265d930c1c41b950a2cc03388ddcd14d2933b)), then back to 5 ([`836183e7…`](https://stellar.expert/explorer/testnet/tx/836183e7c4bab6c1c91ff91a5d7810d6dc9ebf33ed6f401787a22309f75b3a80)). "Try as Pepe" sends the same call with the agent key and is refused. The limit shown on the page is now read from the chain.
- 12 more TypeScript tests (23 in total, the last one for finding the `ant auth login` profile): the Host/Origin rule (now in `src/lib/same-site.ts`), when the provider cashes, and how errors are named.
- The live demo serves the video and its poster (it returned 404 before).
- **Open model instead of a paid API.** The provider now uses any server with an OpenAI-style API, by default an open model on the same machine (`pnpm llm`: Qwen2.5-1.5B with llama.cpp). The Anthropic SDK is gone. The first paid run with a real model showed that Pepe paid about 40% too much, because each piece of text was rounded up; both sides now count the whole answer. On testnet: 176 tokens billed against 172 counted by the model, open [`510a6ec6…`](https://stellar.expert/explorer/testnet/tx/510a6ec63c420659bcd729838eb69cc0e5194ac4db25cd451e04e4a918e3eb18), close [`5fbdc112…`](https://stellar.expert/explorer/testnet/tx/5fbdc112bc71492c884f902bfc186a93432c7d5a579cb29d2b2c5d22cfed77ef). 3 net new TypeScript tests (41 in total).
- **channel-guard v4: security fix.** `__check_auth` sees calls that were signed but never made, so an approval could be saved and used after a freeze. On v3 it moved 0.3 USDC while Pepe was frozen ([`87f84b9d…`](https://stellar.expert/explorer/testnet/tx/87f84b9d8bad220f5efb2cfd9d7492add5d32e0a15791da4d1ea7446b6bcde15)); v4 refuses the same attack with `#4110`. Approvals now expire with their ledger, the transfer checks the provider again, and a channel cannot be recorded twice (`#4113 ChannelExists`). 4 new contract tests (60 in total), and `pnpm prove-hidden-call`. New testnet deployment ([`CDTPMH…3RUH`](https://stellar.expert/explorer/testnet/contract/CDTPMHO3SDJA2V2A2GNVX4AJKA56Y4OUTQVSQF7MC5KM4HU2WRJA3RUH)).
- **Provider and Pepe hardened after an audit.** Messages are checked on both sides (one bad voucher used to stop the provider), credit and the lock belong to the channel, the channel's code and refund wait are checked, Pepe sends its best voucher again with each request, and a network error no longer opens a second channel. 12 new TypeScript tests (38 in total).
- **Keys separated by role.** `pnpm agent` never reads the owner's or the provider's key, and the account that pays fees is no longer the factory's admin.
- Video re-recorded on v4 (2:38, uncut) with the emergency stop and real answers from the open model, and the one-command run repeated from a clean clone.
- README: a 6-minute check, a comparison with x402 and MPP, and what was built during the period.
- **Emergency stop.** The owner freezes Pepe from the demo page or with `pnpm freeze`, and `pnpm unfreeze` restores the same providers. No contract change: it uses v3's allowlist check on opens and top-ups. On testnet: frozen [`828d6237…`](https://stellar.expert/explorer/testnet/tx/828d623721ebb0c7d27448725aa890b1c2f1c43db5ddea688c4fd1871de63849), a new channel refused with `#4104`, Pepe's own attempt to unfreeze refused, money recovered while frozen [`4b404fb7…`](https://stellar.expert/explorer/testnet/tx/4b404fb7c878a50bcef799e5ae31b60518fa597cd5651459c30c0e7409033b5d), unfrozen [`26b04f0c…`](https://stellar.expert/explorer/testnet/tx/26b04f0c1166880cd33dfbf0a8ecf49316c1baf8b1c8f19ab51da3edd4336d74). 4 new contract tests (56 in total, one of them showing that accounts sharing one channel-guard do not share budgets) and 2 new TypeScript tests (26 in total).
- [`docs/USE-CHANNEL-GUARD.md`](docs/USE-CHANNEL-GUARD.md): how to use the policy in another smart account, and what it does not do.
- **channel-guard v3: security fix.** A provider removed by the owner could still receive top-ups in a channel opened earlier (present in v1 and v2). `top_up` now checks the allowlist and refuses with `#4104`; Pepe can still recover its money. 2 new contract tests (52 in total). Proof on testnet with `pnpm prove-revoke`: provider removed [`0de6d369…`](https://stellar.expert/explorer/testnet/tx/0de6d3691c041f4a5368c1ef3b7305a1542852704cb524081900b064577441d9), top-up refused, money back [`2f21318e…`](https://stellar.expert/explorer/testnet/tx/2f21318e7520ae7f919bc129fb396680b4cc956f2dfe6e0e77ace33ac79d3d37).
- README says who it is for. Texts that claimed too much about the attacks were corrected.
- **channel-guard v2: a daily limit per provider.** The owner can cap one provider's share of the day (`set_provider_limit`; 0 removes it). Opens and top-ups to that provider over the cap fail with the new error `#4112 ProviderBudgetExceeded`; spend is tracked even before a cap is set. 6 new contract tests (50 in total), including Pepe's key trying to lift the cap. Deployed as a new testnet account (`CANCCRGW…`); the earlier runs stay on the v1 account and are listed in `deployments/testnet.v1.json`. On testnet: cap [`15988527…`](https://stellar.expert/explorer/testnet/tx/15988527c7672e4a0927ee0c11203095f9807dcb9c23afeba3900bcf74ab5f75), the open to the capped provider refused with `#4112`, Provider A still paid [`9c1a3eac…`](https://stellar.expert/explorer/testnet/tx/9c1a3eac8d84c164ce88737fa839bac1111eb39a2e74edf2e5721a007c86969d), cap removed [`7158d845…`](https://stellar.expert/explorer/testnet/tx/7158d845b5e120818b0af3d114f7459b0c656e10944d9cc2af51c86b2b36071d) and the same open succeeds [`a4882bf7…`](https://stellar.expert/explorer/testnet/tx/a4882bf78db2609268793e54be2bdc87eec3e905ad6d958497585fb0f4035c79). The 8 attacks were run again on v2: 8 of 8 blocked.
- The demo page sets per-provider caps ("Who holds the leash?"), shows them on the provider picker, and names a guard refusal instead of the raw host error.
- **One command, verified from a clean clone.** `./scripts/run.sh` deployed a new copy on testnet, approved the second provider and started the demo; it then paid Provider B and blocked attack 01. Fixes found on the way: real Claude with an `ant auth login` profile, `~/.cargo/bin` found automatically, Rust and the Stellar CLI needed only on the first run, and stale local data moved aside on a redeploy.

## Before the submission period

### 2026-12-13

These commits came before the period opened. They are listed so nothing is hidden.

- channel-guard policy, the vendored one-way channel and the OpenZeppelin smart account (`e122043`).
- Testnet deploy script; TypeScript client; pay-per-token provider and agent; the attack suite (`f0160b4`, `b808aa4`, `d805edb`).
- Demo page, README, one-command run script and license (`ac8cba8`, `f405438`).
- Page redesigns, animated background, light and dark mode (`69b0441` to `30f5862`).
- Static landing page on Vercel with the recorded run (`bfbc26b`, `3de1e6c`).
