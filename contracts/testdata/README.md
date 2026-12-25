# Test fixtures

Compiled contracts that the Rust tests import with `contractimport!`, so `cargo test --workspace` works in a fresh clone without building any wasm first.

| File | Built from | SHA-256 |
|---|---|---|
| `channel.wasm` | `contracts/channel` | `0fe19fcaa38ceeab17be98e61a676dfe62b71edfdec09fb2aa628b4fc8124f45` |
| `channel_factory.wasm` | `contracts/channel-factory` | `2d2e7c4a662f3fb561c9c4e0a5a95b52ca6b659355aa985155ec793baad0007c` |

Both were built with `stellar contract build --locked` (stellar-cli 30.0.1). They are the same bytes as the code on testnet: `channel.wasm` is the `channelWasmHash` in [`deployments/testnet.json`](../../deployments/testnet.json), and `stellar contract fetch --id CAGHXBR44CYEZVJ3NWGDWDWVE5XV3BU3CKQEA2J2H46H2NTRWZHR6HN4 --network testnet` returns `channel_factory.wasm` (checked 2026-12-19). That ID is the v5 factory ([`deployments/testnet.v5.json`](../../deployments/testnet.v5.json)). The v6 factory, `CABBADEKVXV2UFXKZ6JAAPF2N4BODO4OY6QROM4IIBZO2RD4YFKJZWP6` in `deployments/testnet.json`, returns the same bytes (checked 2026-12-24).

[`scripts/check-wasm.sh`](../../scripts/check-wasm.sh), which CI runs on every push, reads this table. It fails if either fixture does not match its hash here, and by default only warns if the wasm built from this commit, or the code on testnet, differs from it. CI runs it with `WASM_STRICT=all`, so on `main` that difference fails too (on a pull request it warns).

`scripts/check-fixtures.sh` (run by hand, not in CI) rebuilds both and fails if either differs from its fixture.
