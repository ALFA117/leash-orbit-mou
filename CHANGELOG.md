# Changelog

Dates are Mexico City time (UTC-6). The Stellar Hacks: Full Orbit submission period opened on 2026-12-14 at 10:00. Every entry links to its commits, so judges can see what was built when.

## During the submission period

### 2026-12-14

- **Reclaim when the provider vanishes.** `Pepe.reclaim()` starts the close from Pepe's smart account, waits out the refund period (12 ledgers, about a minute) so the provider can still cash Pepe's last voucher, then takes the rest back. channel-guard lets both calls through only on channels it saw Pepe open. Available as `pnpm reclaim`, as `GET /api/reclaim` (server-sent events), and as a button in the leash block of the demo page. Run on testnet: close_start [`41bc8cdf…`](https://stellar.expert/explorer/testnet/tx/41bc8cdf7331807e7ee29df1e9a6f1021edf8f9d3f8c6d122e7bc93977e24279), refund [`2fa331ec…`](https://stellar.expert/explorer/testnet/tx/2fa331ec156a4171cd9a44c88868226e5e24bb71f18359c69db5f14be5536daa), 0.5 USDC back to Pepe.
- **The landing shows the recorded reclaim** next to the recorded payment run and attacks.
- **CI on GitHub Actions:** contract tests (the channel and factory compile to wasm first, because the channel-guard tests import them) plus the TypeScript typecheck and tests, on every push and pull request.
- pnpm version pinned in `package.json` so CI installs the same lockfile.
- **A second provider, approved by the owner.** `pnpm approve-provider` creates a testnet provider and has the owner's key (rule 0) add it with `set_providers` ([`c625d770…`](https://stellar.expert/explorer/testnet/tx/c625d77015e062e2e64397a35fca536a37f513193daa5de290ccc61b8535f556)). The demo page gets a provider picker; each provider keeps its own vouchers, close and reclaim. Pepe paid Provider B 162 tokens from the same daily budget (2 to 2.5 of 5 USDC): open [`709cf424…`](https://stellar.expert/explorer/testnet/tx/709cf424212eecda4b364acc39f8b3d24d0cf22d40e50b1c6ba6064391f17789), settle [`2f492d43…`](https://stellar.expert/explorer/testnet/tx/2f492d434793f4c7b4db3b969b9f5a4c7f5eedd435156d3aee7ebe62b904d781).
- The 8 attacks were run again against testnet: still 8 of 8 blocked.
- **Security:** the demo server listens on `127.0.0.1` only and refuses other sites (Origin check) and DNS rebinding (Host check), WebSocket included. Server-side cap on question length.
- README: sequence diagram of the whole flow; the new testnet transactions.
- **Demo video** (`docs/demo.mp4`, 1:38): a screen recording of the live demo on testnet with captions, also on the landing page. Only the one-minute refund wait is cut.
- `SUBMISSION.md` with the DoraHacks text.

## Before the submission period

### 2026-12-13

These commits came before the period opened. They are listed so nothing is hidden.

- channel-guard policy, the vendored one-way channel and the OpenZeppelin smart account (`e122043`).
- Testnet deploy script; TypeScript client; pay-per-token provider and agent; the attack suite (`f0160b4`, `b808aa4`, `d805edb`).
- Demo page, README, one-command run script and license (`ac8cba8`, `f405438`).
- Page redesigns, animated background, light and dark mode (`69b0441` to `30f5862`).
- Static landing page on Vercel with the recorded run (`bfbc26b`, `3de1e6c`).
