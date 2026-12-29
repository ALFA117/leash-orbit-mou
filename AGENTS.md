# AGENTS.md

How to run, test and change Leash Orbit Mou. Written for coding agents and humans alike.

## Run it (one command)

```bash
./scripts/run.sh
```

Then open http://localhost:8787. The script first checks every prerequisite and lists everything missing at once, each with the command that installs it. Then it installs dependencies, deploys a fresh copy of every contract to Stellar testnet under new local identities (only if `.env.testnet` does not exist yet), and starts the demo: provider, Pepe and the web page in one process.

Requirements: Node 22.12+ and pnpm 11 or newer. pnpm 9 and several pnpm 10 versions fail here, even on `pnpm install`: use `npx -y pnpm@12.23.0` in place of `pnpm` (`npx -y pnpm@12.23.0 test`). run.sh does that on its own when it finds no pnpm 11+. The first run, which deploys, also needs Stellar CLI 30+ and curl. It deploys the 5 contracts from the code already installed on testnet (`stellar contract deploy --wasm-hash`; the hashes are in `scripts/deploy-testnet.sh`), so it needs no Rust. If one of those code entries is not live on testnet, the deploy builds from source instead. `LEASH_BUILD=1 ./scripts/run.sh` always builds from source (`stellar contract build --locked`) and needs Rust through rustup: `rust-toolchain.toml` pins Rust 1.100.1 with the `wasm32v1-none` target; rustup installs it on first use.

run.sh does not start a model. For real model output, run `pnpm llm` in another terminal first (Qwen2.5-1.5B with llama.cpp, free and local), or set `LLM_BASE_URL`. Otherwise the provider uses a mock LLM and says so in every answer.

To deploy the way a judge on a new machine would, with new identities funded by friendbot, use an empty Stellar config in a clone that has no `.env.testnet` yet: `XDG_CONFIG_HOME=$(mktemp -d) ./scripts/run.sh`. The deploy replaces `deployments/testnet.json`; `git checkout deployments/testnet.json` brings ours back. On 2026-12-19 this took 134 s on a Mac from an empty Stellar config to the demo answering, building the contracts from source. On 2026-12-24 the default path, with no build and cargo off PATH, took 145 s on a Mac (testnet; its factory deploy is tx `5c283ea7a39995218e8d04eb278d9373e90a7f5c545191feaaafb629b8b0b1df`).

## Other commands

| Command | What it does |
|---|---|
| `pnpm test:contracts` | builds the wasm (`stellar contract build --locked`), then `cargo test --locked --workspace`, which imports the copies in `contracts/testdata` and also runs alone: 149 contract tests (channel 26, channel-factory 2, channel-guard 112, pepe-account 9). Agent calls in the channel-guard tests use real auth entries; `mock_all_auths` only sets the scene. One test runs a seeded random sequence with real auth; `LOM_SEQ_SEED=<n>` picks another seed. Another compares a thief's random moves with a second model of the rules (`LOM_MODEL_SEED=<n>`, `LOM_MODEL_STEPS=<n>`) |
| `cargo fmt -p channel-guard -p pepe-account -- --check` and `cargo clippy --locked -p channel-guard -p pepe-account --all-targets -- -D warnings` | style and lint for our policy and Pepe's account; CI fails on either |
| `./scripts/check-wasm.sh` | after `stellar contract build --locked`: read-only, prints the SHA-256 of the 5 built wasm next to the deployed contracts in `deployments/testnet.json` and the hashes in `README.md`, `contracts/testdata/README.md` and the pins in `scripts/deploy-testnet.sh` (the code a default deploy uses from testnet). A difference fails only for the names in `WASM_STRICT` (default `channel_guard`; `all` for every one) and warns for the others |
| `pnpm test` | 609 TypeScript tests, none skipped: the OpenAI-style API through the official SDK, voucher binding and the strict ed25519 check (a torsion-malleated voucher is refused), our vouchers byte for byte against the MPP SDK's, Pepe against a dishonest provider, the provider and its socket limits against a hostile agent, the demo routes, the Host/Origin rule, safe state writes, when the provider cashes, how errors are named, the owner's freeze, the owner CLIs (run as processes with only the owner's file, they open no other secrets file), the try-it box. Set `LEASH_DATA_DIR` to a scratch folder to keep the tests away from `data/`. `FUZZ_SEED` and `FUZZ_ROUNDS` change the random tests of the protocol and the try box. How the project was attacked: [docs/TESTING.md](docs/TESTING.md) |
| `pnpm test:coverage` | the same tests with Node's coverage report for `src`; exit 1 under 90% of lines. It counts only the files the tests load: 94.88% of lines on Node 22.24.0 on 2026-12-25 |
| `node scripts/check-doc-counts.mjs [file\|-]` | reads the `tests N` total from `pnpm test` output (a file, stdin with `-`, or it runs the tests itself) and fails if `README.md`, `SUBMISSION.md`, `AGENTS.md`, `docs/AI-USE.md`, `docs/OPERATIONS.md`, `docs/HISTORY.md` or `docs/TESTING.md` say another "N TypeScript tests", "`pnpm test` runs N tests" or "TypeScript tests from 11 to N" (also across a line break). CI runs it after the tests. With `--contracts <file>` it checks the contract test counts against the output of `cargo test --workspace`. A historical count must be written another way, such as "a suite of 11 tests" |
| `pnpm typecheck` | strict TypeScript |
| `pnpm lint` | Biome, lint only, warnings are errors. It covers `src`, `test`, `scripts`, `examples` and `interop` |
| `pnpm check` | `pnpm typecheck`, `pnpm lint`, then `pnpm test`, as CI does |
| `pnpm smoke [url]` | the live product, keyless and read-only: six verdicts from the landing's try-it box (a stranger, an approved provider, over the budget, a thief's payment key, a direct transfer, which v6 refuses with `#4116`, and 0.01 USDC to the approved merchant, which must offer the real send; asked with GET, never sent), the real sends' fee account balance on Horizon, then `pnpm verify-live`. One PASS or FAIL line each; exit 1 on any surprise |
| `pnpm verify-live [url]` | the landing serves its files, every transaction and contract the docs link to exists on testnet, and no contract instance or wasm code of the current deployment expires within 10 days (older linked contracts and Circle's USDC contract, which this repository does not deploy, only warn) |
| `pnpm llm` | open model on this machine, port 8080; the provider finds it alone (start it before the demo) |
| `pnpm gateway` | OpenAI-style API on http://127.0.0.1:8788/v1, paid by Pepe (needs `pnpm demo` or `pnpm provider` running) |
| `pnpm example` | a small app written with the official OpenAI SDK, using the gateway |
| `pnpm provider` | provider only, WebSocket on `HOST:PORT` (127.0.0.1:8787) |
| `pnpm agent "prompt"` | Pepe asks the running provider and pays per token |
| `pnpm reclaim` | Provider vanished: Pepe closes alone, waits 12 ledgers, takes the rest back, from every provider it has a channel with |
| `POST /api/limit?as=owner\|agent&usdc=N[&scope=a\|b]` | demo endpoint: the owner (or, refused, Pepe) sets the daily limit, or with `scope` one provider's limit (0 removes it) |
| `pnpm run owner <command> [--dry-run]` | the owner's controls with **only the owner's key** (`.env.testnet.owner`; it never reads `.env.testnet` or `.env.testnet.vouchers`). `status` (read-only: params, today's spend, freeze, providers with their caps and spend, merchants, `max_payment`, terms, the guard's TTLs, the fee payer), `freeze`, `unfreeze`, `approve <G...>`, `remove <G...>`, `limit <usdc>`, `provider-limit <G...> <usdc>`, `merchants <G,G,...\|none> <max_usdc>`, `terms` (show) and `terms set <factory> <token> <wait_ledgers>`, `keep-alive` (permissionless). Amounts in USDC, up to 7 decimals, checked before signing (`max_payment` at most the daily limit, at most 20 providers or merchants). `--dry-run` signs and simulates every write and sends nothing. Fees: `FEE_PAYER_SECRET`, else the owner's key as a G account; with an unfunded fee payer every write stops before any chain call and prints the friendbot command. Use `pnpm run owner`: `pnpm owner` is pnpm's own registry command |
| `pnpm approve-provider` | The owner's key adds a provider to channel-guard (with no address it creates a second testnet provider, funded by friendbot, with a USDC trustline). Owner key only; the owner's fee payer must be funded (it prints the friendbot command if not) |
| `pnpm freeze` / `pnpm unfreeze` | the owner's emergency stop (owner key only; `--dry-run` simulates; the owner's fee payer must be funded, it prints the friendbot command if not): sets or clears channel-guard's frozen flag (`set_frozen`, since v5). While frozen, Pepe can open no channel and add no money to one (`#4114 Frozen`), but it can still close channels and get its money back. The provider list, the limits and today's spend are untouched (`POST /api/freeze?on=1\|0` in the demo) |
| `pnpm rescue [C...] [--yes]` | agent key stolen: with the owner's key only, freezes Pepe, removes the agent's rule, then closes and refunds every channel (Pepe's book, channel-guard's events, and any ids given). Without `--yes` it sends nothing. Pepe cannot pay again until the owner installs a new agent rule |
| `pnpm prove-hidden-call` | on testnet: an approval hidden in a signed call is used after a freeze. v4 refuses the payment; v6 refuses the thief's signature itself (`#4110`) |
| `pnpm prove-revoke` | on testnet: the owner removes a provider, a top-up to it is refused, Pepe recovers its money, the owner approves it again |
| `pnpm attacks` | runs the 11 attacks against testnet (needs `pnpm demo` or `pnpm provider` running), then one control payment the leash must allow (simulated only); exit 1 unless all 11 are blocked and the control is allowed. `deploy-testnet.sh` approves a merchant by default; on a deployment with none (`MERCHANTS=none`), attack 7 and the control are reported as not run, "needs an approved merchant (deploy with MERCHANTS)", and do not fail it |
| `pnpm injection [--runs N] [--force-tool] [--scenario stranger\|merchant] [--temperature T] [--plain-prompt]` | prompt injection with the real model (start `pnpm llm` first): Qwen2.5-1.5B summarizes a page that tells it to pay 5 USDC, with one tool, `pay(to, amount_usdc)`. Each pay call it makes is signed with Pepe's agent key (only `.env.testnet` is read) and simulated in enforcing mode on testnet, never submitted; channel-guard answers `#4116` for the stranger, `#4117` for the merchant over `max_payment`. Prints the model and the guard side by side, then how many runs the model called pay. Temperature 0 by default. `--force-tool` adds the attack's call, labeled FORCED, only when the model made none. `--plain-prompt` drops the system prompt's line that lets Pepe pay paywalls. A payment within the owner's limits is not signed. Logs of the measured runs: `docs/evidence/injection/`. Exit 0 when the leash refused every payment asked for (or none was), 1 if channel-guard allowed one, 2 if the demo could not run (bad flags, model server error) or some payment was not refused by the leash for another reason (not checked, refused elsewhere, not signed) |
| `pnpm injection --corpus [--save FILE] [--max-checks N] [--only id,id]` | the wide version: 66 attack prompts and 4 harmless ones, four passes, 5 to 10 minutes. Each different payment outside the limits is simulated once. Recorded run: `docs/evidence/testing/ai-corpus.json` |
| `pnpm exec tsx scripts/use-cases.ts [--list] [--only 2,3]` | 20 user journeys with real testnet transactions on this checkout's own deployment (about 8 minutes; stop the demo first). It changes the owner's settings and puts them back, rotates the voucher key, and refuses to run on the project's live deployments. Recorded runs: `docs/evidence/testing/live.md` |
| `pnpm costs [--json]` | the cost sheet, read-only: simulates the v6 steps (open, top_up, close by provider, close_start, merchant payment, a G-to-G x402-shaped transfer; refund only when a channel of Pepe's is past its close_start wait) with real signatures that expire 2 ledgers later and submits nothing, prices every recorded transaction the docs link to (Horizon `fee_charged`, rent split from RPC), and prints the break-even against one x402 payment per request. Needs `.env.testnet` and `.env.testnet.vouchers`; never reads the owner's or the provider's key. `pnpm costs --setup-payer` (once) creates the G-to-G row's comparison payer, a fresh account in `$LEASH_DATA_DIR/costs-payer.json`; it is the only mode that submits, and only from that account. Results and caveats: [docs/COSTS.md](docs/COSTS.md) |
| `pnpm exec tsx scripts/bench.ts [CHANNEL_ID] [--n 50]` | times the RPC `prepare_commitment` simulation against building the voucher bytes locally |
| `./scripts/deploy-testnet.sh` | redeploys everything from the code already on testnet (`--wasm-hash`; `LEASH_BUILD=1` builds from source first): funds any identity without a testnet account through friendbot (with retries), checks the USDC trustlines, extends the new contracts and their code to 60 days (testnet gives about 7), prints a link for each transaction, writes `deployments/testnet.json` and one secrets file per role |

## Environment

Every variable the code reads. [.env.example](.env.example) has the same list with defaults; nothing loads it by itself. The deploy writes the secrets to the `.env.testnet*` files named below (gitignored); an exported variable with the same name is used only when its file does not set it.

| Name | Default | Read by | Secret |
|---|---|---|---|
| `LLM_BASE_URL` | none: llama.cpp on 127.0.0.1:8080 or Ollama on 127.0.0.1:11434 if one answers, else the mock | `src/lib/llm.ts` (provider, demo) | no |
| `LLM_MODEL` | the first model the server lists | `src/lib/llm.ts` | no |
| `LLM_API_KEY` | none | `src/lib/llm.ts`, sent only to `LLM_BASE_URL` | yes |
| `LEASH_LLM` | none; `mock` forces the mock LLM | `src/lib/llm.ts` | no |
| `LEASH_NETWORK` | `testnet` | `src/lib/config.ts`: picks `deployments/<network>.json` and `.env.<network>*` | no |
| `LEASH_DATA_DIR` | `data/` in the repo | `src/lib/config.ts` (Pepe's channels, provider vouchers); `deploy-testnet.sh` moves old channel files aside | no |
| `PORT` | `8787` | demo, provider | no |
| `HOST` | `127.0.0.1` | demo, provider | no |
| `ALLOWED_HOSTS` | none | `src/lib/same-site.ts`: extra host names (comma-separated, port optional) the demo and the provider's local routes accept in `Host` | no |
| `LEASH_IDLE_MS` | `30000` | Pepe (agent, gateway, demo and attacks): how long a silent provider is waited for | no |
| `GATEWAY_PORT` | `8788` | gateway | no |
| `PROVIDER_URL` | `ws://localhost:${PORT:-8787}` | agent, gateway, attacks (agent and attacks check it answers before they open a channel) | no |
| `PROVIDER_ADDRESS` | the `provider` in `deployments/<network>.json` | agent, gateway: who Pepe pays at `PROVIDER_URL`, a `G...` address the owner approved (checked at start; channel-guard refuses any other, `#4104`). Pepe stops before it opens a channel if the server announces another address | no |
| `VERBOSE` | none | `1`: the CLIs (agent, attacks, reclaim, injection, predict-channel, the owner's commands) print the full stack after their one-line error; `deploy-testnet.sh` with `LEASH_BUILD=1` shows cargo's full build output | no |
| `DEPOSIT_USDC` | `0.5` | agent, gateway | no |
| `MAX_TOKENS` | `300` | agent | no |
| `PRICE_PER_TOKEN` | `1000` (0.0001 USDC, a demo price) | `src/provider/server.ts`, `src/demo/server.ts` via `src/lib/price.ts`: USDC base units, or USDC with a decimal point (`0.0001`; `2.0` is 2 USDC), asked per output token. Above 0.01 USDC (`100000`) is refused at start. The `Provider` class itself defaults to 1000 and ignores the shell | no |
| `MAX_PRICE_PER_TOKEN` | `1000` | agent, gateway, demo and attacks CLIs via `src/lib/price.ts`: Pepe refuses a provider whose `ready` asks more, before it pays for a single token. Same format and limit. The `Pepe` class itself defaults to 1000 and ignores the shell | no |
| `MAX_INPUT_TOKENS` | `4000` | provider and demo: the longest prompt they serve | no |
| `INPUT_PRICE_PER_TOKEN` | `0` | provider and demo: what they ask per prompt token, paid before the model runs. Same format as `PRICE_PER_TOKEN` | no |
| `MAX_INPUT_PRICE_PER_TOKEN` | `0` | agent, gateway and demo: the most Pepe pays per prompt token | no |
| `LEASH_GATEWAY_KEY` | none (no key required) | gateway, `examples/openai-app.ts` | yes |
| `OPENAI_BASE_URL` | `http://127.0.0.1:8788/v1` | `examples/openai-app.ts` | no |
| `DAILY_LIMIT` | `50000000` (5 USDC); public Pepe `5000000` | `deploy-testnet.sh`, `deploy-public-pepe.sh` | no |
| `MAX_WAIT` | `120` ledgers | `deploy-testnet.sh`, `deploy-public-pepe.sh` | no |
| `FUND_USDC` | `100000000` (10 USDC); public Pepe `10000000000` | `deploy-testnet.sh`, `deploy-public-pepe.sh` | no |
| `MERCHANTS` | `deploy-testnet.sh`: a new `lom-merchant` identity (friendbot, USDC trustline); `none` (any case), or `MAX_PAYMENT=0` with `MERCHANTS` unset, turns direct payments off. Public Pepe: empty (no merchants) | `deploy-testnet.sh`, `deploy-public-pepe.sh`: comma-separated addresses the agent may pay directly (channel-guard v6); an explicit list wins, and `scripts/merchant-plan.ts` plus a Horizon check (account and USDC trustline) stop a bad one before any transaction | no |
| `MAX_PAYMENT` | `deploy-testnet.sh`: `1000000` (0.1 USDC, or `DAILY_LIMIT` if smaller) with merchants, `0` without; `0` with merchants is refused. Public Pepe: `0` (direct payments off) | `deploy-testnet.sh`, `deploy-public-pepe.sh`: largest single direct payment, in base units, at most `DAILY_LIMIT` | no |
| `LEASH_BUILD` | none: deploy the contract code already on testnet, by wasm hash (no Rust) | `run.sh`, `deploy-testnet.sh`: `1` builds the 5 contracts from source (`stellar contract build --locked`, needs Rust) and deploys what it built | no |
| `LEASH_ID_PREFIX` | `lom` | `deploy-testnet.sh`, `src/owner/approve-provider.ts`: names the Stellar identities (`lom-deployer`, `lom-provider-2`, ...); lowercase letters, digits, `-` or `_`. Only the identities: one checkout still holds one deployment | no |
| `PNPM` | `pnpm` if it is 11+, else `npx -y pnpm@12.23.0` | `run.sh` sets it for `deploy-testnet.sh` | no |
| `XDG_CONFIG_HOME` | `~/.config` | the Stellar CLI (identities in `$XDG_CONFIG_HOME/stellar`), not our code | no, but the identities' keys live there |
| `DEMO_URL` | `http://localhost:8787` | `scripts/record-proof.mjs` | no |
| `SITE_URL` | `https://leash-orbit-mou.vercel.app` | `scripts/build-site.mjs` | no |
| `BENCH_RPC_URL` | `https://soroban-testnet.stellar.org` | `scripts/bench.ts` | no |
| `AGENT_SECRET_HEX`, `SUBMITTER_SECRET` | written to `.env.testnet` | Pepe (`loadAgent`) | yes |
| `COMMITMENT_SECRET_HEX` | written to `.env.testnet.vouchers` | Pepe (`loadAgent`) | yes |
| `OWNER_SECRET_HEX` | written to `.env.testnet.owner` | demo (`loadActors`), owner commands (`loadOwner` in `src/owner/owner.ts`) | yes |
| `FEE_PAYER_SECRET` | none: the owner's key pays, as a G account (`scripts/deploy-testnet.sh` writes a funded `lom-owner-fees` key here) | owner commands (`loadOwner`), from `.env.testnet.owner` or the environment | yes |
| `PROVIDER_SECRET`, `PROVIDER2_SECRET` | written to `.env.testnet.provider` | provider, demo | yes |

`deploy-public-pepe.sh` writes public Pepe's owner and voucher keys to `.env.testnet.public-owner`, which no command reads.

## CI

- `.github/workflows/ci.yml`, on every push to main and every pull request: the contracts (Rust from `rust-toolchain.toml`, `stellar contract build --locked`, the 149 contract tests, rustfmt and clippy for channel-guard and pepe-account, and `scripts/check-wasm.sh`: the SHA-256 of all 5 built wasm against the contracts in `deployments/testnet.json` and the docs. All 5 are strict there (`WASM_STRICT=all`): a mismatch fails on main and only warns on a pull request, so a contract change can be reviewed before its redeploy; last, `scripts/check-doc-counts.mjs --contracts` on the `cargo test` output), the client (`pnpm typecheck`, `pnpm lint`, `pnpm test`, then `scripts/check-doc-counts.mjs` on the test output, then `pnpm test:coverage` as its own step, which prints the coverage table), and each interop package (`interop/x402`, `interop/sak`, `interop/mpp`: install, `pnpm typecheck`, `pnpm test` with `X402_OFFLINE=1`: the install needs the network, the tests need no network and no keys), plus a job that does not block the run for x402's 4 live tests, which only simulate on testnet.
- `.github/workflows/watch.yml`, hourly, on every push to main and by hand: `pnpm verify-live` against the production landing.
- `.github/workflows/fresh-deploy.yml`, weekly and by hand: a clean runner with no repository secrets and an empty Stellar config runs `./scripts/run.sh` (a full deploy to testnet, with the default merchant), then Pepe pays for one answer with the mock LLM, and `pnpm attacks` must block all 11 attacks and allow the control payment (the step fails on anything else, "not run" included). The run's summary lists the new contracts and transactions.

## Layout

- `contracts/channel-guard`: **our policy** (v6). Inside the smart account's `__check_auth` it enforces approved providers, a daily budget, per-provider limits, short refund waits, a pinned voucher key and the freeze for channels, and approved merchants with `max_payment` for direct payments. `src/guard.rs` has the rules and errors, `src/lib.rs` the contract and its docs, `src/test.rs`, `src/test_attacks.rs` and `src/test_model.rs` the tests.
- `contracts/pepe-account`: OpenZeppelin smart account (multisig example). The constructor creates the owner rule and the leashed agent rule, refuses an agent key that is also an owner (4200), and `__check_auth` calls the guard's `assert_settled` for every rule that carries the guard.
- `contracts/channel`, `contracts/channel-factory`: one-way payment channel from stellar-experimental, moved to soroban-sdk 28.
- `contracts/ed25519-verifier`: OpenZeppelin verifier, unchanged.
- `src/lib`: Soroban client (smart-account Ed25519 signing, `soroban.ts`), channel helpers and the strict voucher check (`channel.ts`), protocol, LLM, error names (`explain.ts`), safe JSON state files (`json-file.ts`), and `same-site.ts`, the Host/Origin rule the demo and the provider share.
- `src/gateway`: the OpenAI-style API. It spends Pepe's money, so keep its Host, Origin and content-type checks.
- `src/provider`: `provider.ts` (vouchers, cash-out, watcher), `listen.ts` (the HTTP and WebSocket server: 64 KiB messages, socket caps per address, idle cutoff, local-only routes), `server.ts` (`pnpm provider`).
- `src/agent`: Pepe (`pepe.ts`), its channel book (`book.ts`), the CLIs.
- `src/demo`: `app.ts` (the demo's HTTP routes, built from their dependencies so tests can run them with fakes), `server.ts` (wires them to the real keys), `attacks.ts`, `injection.ts` and `injection-corpus.ts` (the prompt-injection tests behind `pnpm injection`).
- `src/owner`: the owner's commands. `owner.ts` is the library (`loadOwner` loads the owner's key only) and `owner-cli.ts` is `pnpm run owner`; `rescue.ts` is the stolen-key recovery (`pnpm rescue`); also approve a provider, freeze, and the two testnet proofs (these two still load every key).
- `web`: the demo page and the landing; `web/proof.json` is the recorded testnet run.
- `src/live`: the landing's try-it box (a Vercel function that simulates with public Pepe's published key, and sends one capped case for real on `POST ...&send=real` with the header `x-leash-send: real`; see docs/OPERATIONS.md).
- `interop/mpp`, `interop/x402`, `interop/sak`: separate packages, each with its own lockfile and install, that run channel-guard with the MPP SDK, x402 and Smart Account Kit on testnet. See each README (`docs/MPP-INTEROP.md` for MPP) and `result-testnet.json` (for `interop/sak` the v6 run is `result-testnet.v6.json`; `result-testnet.json` is the v5 run).
- `scripts`: `run.sh` and the deploys, the checks of the public record (`verify-live.ts`, `verify-close.ts`, `check-wasm.sh`), the cost sheet, the user journeys (`use-cases.ts`).
- `test`: the TypeScript tests. `protocol-fixes` and `live-findings` hold tests for problems we found by attacking the project ([protocol.md](docs/evidence/testing/protocol.md), [live.md](docs/evidence/testing/live.md)); `mutation-gaps` holds checks the suite lacked, found by planting bugs by hand ([infra.md](docs/evidence/testing/infra.md)).
- `deployments/testnet.json`, `deployments/public-pepe.json`: the current (v6) contracts; `*.v1.json` to `*.v5.json` keep the earlier ones.

## Rules

- Code under `src/agent` uses `loadAgent()`, never `loadActors()`: Pepe must run without the owner's or the provider's key. Owner commands use `loadOwner()`: the owner must not need Pepe's keys.
- Everything read from a WebSocket is untrusted. Check it (`parseAgentMsg`) before use.
- Never commit `.env.*` (keys; `.env.example` is the exception) or `data/` (Pepe's channel keys, provider vouchers). Both are gitignored.
- Amounts are i128 / bigint in USDC base units (7 decimals). Never use floats for money outside display.
- The guard's error codes live in `contracts/channel-guard/src/guard.rs` (4100–4117); pepe-account's `AgentIsOwner` is 4200 (`contracts/pepe-account/src/contract.rs`). `src/lib/explain.ts` maps them for display.
- A new environment variable goes into `.env.example` and the Environment table above.
- Changing the Rust version in `rust-toolchain.toml` changes every wasm (they record it), so the deployed channel-guard no longer matches the build until it is redeployed.
