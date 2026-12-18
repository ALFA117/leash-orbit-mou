# Contributing

Thanks for looking. Issues and pull requests are welcome.

## Run it

You need Node 22, pnpm, Rust and the Stellar CLI.

```bash
pnpm install
./scripts/run.sh        # creates testnet accounts, deploys, starts the model, the provider and the demo
```

## Before a pull request

```bash
pnpm typecheck
pnpm test
stellar contract build --locked && cargo test --locked --workspace
```

If you change channel-guard, also run the attacks against your own testnet deployment and say the result in the pull request:

```bash
pnpm attacks
```

If you change anything the docs link to (a transaction, a contract, the landing), run:

```bash
pnpm verify-live
```

## Rules for changes

- **Keep the leash honest.** A change that loosens one of the four rules needs a test that shows why it is still safe.
- **Testnet only.** No mainnet addresses, no real secrets, no `.env` files in commits.
- **Say what is recorded and what is live.** Numbers in the docs come from a run on testnet, with its date and transaction links.
- **Say when AI helped.** Add a `Co-Authored-By` line to commits drafted with an AI assistant, as the history already does. See [docs/AI-USE.md](docs/AI-USE.md).

## Code of conduct

This project follows the [Contributor Covenant 2.1](CODE_OF_CONDUCT.md).
