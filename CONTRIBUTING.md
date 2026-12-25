# Contributing

Thanks for looking. Issues and pull requests are welcome.

## Run it

You need Node 22.12 or newer and pnpm 11 or newer. With an older pnpm, type `npx -y pnpm@12.23.0` in place of `pnpm`. The first run deploys your own contracts to testnet from the code already installed there, so it also needs the Stellar CLI 30+ and curl, but no Rust. `LEASH_BUILD=1 ./scripts/run.sh` builds the contracts from source first and needs Rust through rustup (`rust-toolchain.toml` pins the version and the `wasm32v1-none` target). `./scripts/run.sh` checks all of this first and lists whatever is missing, with the command that installs it.

```bash
./scripts/run.sh        # installs packages, creates testnet accounts, deploys, starts the provider and the demo
```

run.sh does not start a model. For real answers, run `pnpm llm` in another terminal first; without a model the provider answers with mock text and labels it.

## Before a pull request

```bash
pnpm check              # pnpm typecheck, pnpm lint, then pnpm test, as CI does
pnpm test:contracts     # stellar contract build --locked && cargo test --locked --workspace
```

If you change channel-guard, also run the attacks against your own testnet deployment and say the result in the pull request:

```bash
pnpm attacks
```

If you change anything the docs link to (a transaction, a contract, the landing), run:

```bash
pnpm smoke              # the live try-it box's verdicts and fee account, then pnpm verify-live
```

## Rules for changes

- **Keep the leash honest.** A change that loosens one of channel-guard's rules needs a test that shows why it is still safe.
- **Testnet only.** No mainnet addresses, no real secrets, no `.env` files in commits (`.env.example` lists every variable, with empty placeholders for the secrets).
- **Say what is recorded and what is live.** Numbers in the docs come from a run on testnet, with its date and transaction links.
- **Say when AI helped.** Add a `Co-Authored-By` line to commits drafted with an AI assistant, as the history already does. See [docs/AI-USE.md](docs/AI-USE.md).

## Code of conduct

This project follows the [Contributor Covenant 2.1](CODE_OF_CONDUCT.md).
