# AGENTS.md

How to run, test and change Leash Orbit Mou. Written for coding agents and humans alike.

## Run it (one command)

```bash
./scripts/run.sh
```

Then open http://localhost:8787. The script installs dependencies, deploys a fresh copy of every contract to Stellar testnet under new local identities (only if `.env.testnet` does not exist yet), and starts the demo: provider, Pepe and the web page in one process.

Requirements: Node 22.12+ with pnpm, Stellar CLI 30+, Rust with `rustup target add wasm32v1-none`.
For real model output, run `pnpm llm` in another terminal first (Qwen2.5-1.5B with llama.cpp, free and local), or set `LLM_BASE_URL`. Otherwise the provider uses a mock LLM and says so in every answer.

## Other commands

| Command | What it does |
|---|---|
| `cargo test --workspace` | 65 contract tests, 37 of them for channel-guard (real auth entries, no `mock_all_auths`) |
| `cargo fmt -p channel-guard -- --check` and `cargo clippy -p channel-guard --all-targets -- -D warnings` | style and lint for our policy; CI fails on either |
| `pnpm test` | 49 TypeScript tests: the OpenAI-style API through the official SDK, voucher binding, Pepe against a dishonest provider, the provider against a hostile agent, the demo's Host/Origin rule, when the provider cashes, how errors are named |
| `pnpm typecheck` | strict TypeScript |
| `pnpm llm` | open model on this machine, port 8080; the provider finds it alone (start it before the demo) |
| `pnpm gateway` | OpenAI-style API on http://127.0.0.1:8788/v1, paid by Pepe (needs `pnpm demo` or `pnpm provider` running) |
| `pnpm example` | a small app written with the official OpenAI SDK, using the gateway |
| `pnpm provider` | provider only, WebSocket on `PORT` (8787) |
| `pnpm agent "prompt"` | Pepe asks the running provider and pays per token |
| `pnpm reclaim` | Provider vanished: Pepe closes alone, waits 12 ledgers, takes the rest back |
| `POST /api/limit?as=owner\|agent&usdc=N[&scope=a\|b]` | demo endpoint: the owner (or, refused, Pepe) sets the daily limit, or with `scope` one provider's limit (0 removes it) |
| `pnpm approve-provider` | The owner's key adds a provider to channel-guard (with no address it creates a second testnet provider) |
| `pnpm freeze` / `pnpm unfreeze` | the owner's emergency stop: empties the allowlist, then restores it (`POST /api/freeze?on=1\|0` in the demo) |
| `pnpm prove-hidden-call` | on testnet: an approval hidden in a signed call is used after a freeze. v4 refuses it |
| `pnpm prove-revoke` | on testnet: the owner removes a provider, a top-up to it is refused, Pepe recovers its money, the owner approves it again |
| `pnpm attacks` | runs the 9 attacks against testnet (needs `pnpm provider` running) |
| `./scripts/deploy-testnet.sh` | redeploys everything; writes `deployments/testnet.json` and one secrets file per role |

## Layout

- `contracts/channel-guard`: **our policy**. Enforces approved providers, a daily budget, short refund waits and channel-only spending inside the smart account's `__check_auth`.
- `contracts/pepe-account`: OpenZeppelin smart account (multisig example), constructor changed to create the owner rule and the leashed agent rule.
- `contracts/channel`, `contracts/channel-factory`: one-way payment channel from stellar-experimental, moved to soroban-sdk 28.
- `contracts/ed25519-verifier`: OpenZeppelin verifier, unchanged.
- `src/lib`: Soroban client (smart-account Ed25519 signing), channel helpers, protocol, LLM.
- `src/gateway`: the OpenAI-style API. It spends Pepe's money, so keep its Host, Origin and content-type checks.
- `src/provider`, `src/agent`, `src/demo`, `web`: provider, Pepe, demo server and page.

## Rules

- Code under `src/agent` uses `loadAgent()`, never `loadActors()`: Pepe must run without the owner's or the provider's key.
- Everything read from a WebSocket is untrusted. Check it (`parseAgentMsg`) before use.
- Never commit `.env.*` (keys) or `data/` (Pepe's channel keys, provider vouchers). Both are gitignored.
- Amounts are i128 / bigint in USDC base units (7 decimals). Never use floats for money outside display.
- The guard's error codes live in `contracts/channel-guard/src/guard.rs` (4100–4115); `src/lib/explain.ts` maps them for display.
