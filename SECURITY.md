# Security policy

Leash Orbit Mou runs on **Stellar testnet only**. It holds no real money and has not been audited. We still want to hear about every problem, because the point of the project is that the leash holds even when the agent's key is stolen.

## Supported version

Only **v6** is supported: channel-guard v6 and pepe-account v6, with the contract IDs in [`deployments/testnet.json`](deployments/testnet.json) and [`deployments/public-pepe.json`](deployments/public-pepe.json). The v1 to v5 deployments (`deployments/*.v1.json` to `*.v5.json`) are kept as history and get no fixes. `scripts/check-wasm.sh` compares the 5 wasm a commit builds with the contracts named in `deployments/testnet.json` and the hashes in the docs. CI runs it with all 5 contracts strict: on a push to `main` a difference fails the run, on a pull request it prints a warning. Run by hand with no settings, only channel-guard is strict.

## Reporting a problem

Please do not describe a vulnerability in a public issue.

1. If this repository's *Security* tab shows **"Report a vulnerability"**, use it: it opens a private GitHub security advisory. On 2026-12-24 private vulnerability reporting was not enabled, so the button may not be there.
2. If it is not there, open an issue titled "Security contact" with no details, and we will reply with a private channel.

Please include the contract or file, the commit you tested, the steps, and what you could make Pepe or the provider do. On testnet, a working proof is welcome: a transaction hash says more than a description.

## What counts

The most valuable reports break one of the rules channel-guard v6 enforces:

- Pepe pays a provider the owner did not approve.
- Pepe spends more than the daily budget, in total or for one provider.
- Pepe moves money outside a payment channel, other than a direct payment to an approved merchant up to `max_payment`.
- Pepe locks money for longer than the refund window, other than by the first known gap below.
- Pepe opens or funds a channel, or pays anyone, while frozen; or opens or funds a channel with a voucher key the owner did not pin.
- The owner loses control (freeze, limits, providers, merchants).

Also in scope: a provider cashing more than Pepe signed, Pepe losing money when a provider vanishes, and the gateway or demo server accepting requests from other sites.

## Known limits, not vulnerabilities on their own

These are documented in the README, mostly under [*Honest notes*](README.md#honest-notes). [docs/TESTING.md](docs/TESTING.md) says what we attacked ourselves and how it ended.

- The demo loads every key on one machine. Its routes that spend answer only `POST`, and other sites are refused.
- The channel factory has an admin, who can change the code of future channels.
- Blocked attacks leave no transaction hash, because they fail in simulation.
- The budget is a UTC calendar day. It resets at 00:00 UTC, so up to twice the daily limit can leave within seconds around midnight UTC.
- A thief with Pepe's agent key alone can pay the approved merchants directly, up to `max_payment` each time and inside the daily budget. The same thief can also lock money in channels to approved providers, up to the daily budget each day, until the owner freezes Pepe. Only a thief who also has the voucher key can spend that money on answers. In no case can they pay anyone else, go over the budget, or keep the money.
- **Known gap in v6: a stolen agent key can delay refunds.** Each `close_start` before the wait ends starts the wait again, and the guard always allows it, also while Pepe is frozen. So a thief with the agent key who keeps sending it can hold the money in Pepe's open channels for longer than the refund window, and channels opened on different days add up to more than one daily budget. No money is lost or sent to anyone else. Two ways out: the owner runs `pnpm rescue`, which removes the agent's rule (`remove_context_rule`), then calls `close_start` and `refund` on every channel through the owner rule ([docs/OPERATIONS.md](docs/OPERATIONS.md)); or the provider closes the channel with a voucher signed by Pepe's voucher key, which returns the rest at once. The tests `repeated_close_start_delays_the_refund_until_the_owner_removes_the_rule` and `held_channels_add_up_over_days_and_a_provider_close_frees_them` in `contracts/channel-guard/src/test_attacks.rs` pin this. A fix needs new contract code ([docs/MAINNET.md](docs/MAINNET.md), step 2).
- **Known gap in v6, only on wallets that do not call `assert_settled`: a token change can strand money.** After `set_terms` changes the token, a stolen agent key can send the new token into an old channel, which cannot move it. Nobody gains it, but the owner loses up to the daily limit per day until freezing. Pepe's account is not affected. Use a new rule for a new token ([docs/USE-CHANNEL-GUARD.md](docs/USE-CHANNEL-GUARD.md), section 2). A fix (compare the channel's token) needs new contract code.
- **Known gap in v6: a payment is charged when it is authorized, even if the transaction never runs it.** Pepe's key can hide any payment it could make under another call it signs: an `open` with its deposit, a `top_up` with its deposit, or a direct payment to an approved merchant. If the hidden payment passes the guard's checks, it is charged to today's budget (and, for a channel payment, to that provider's share). No money moves and nothing can be stolen; its only effect on money is that it uses up Pepe's own daily budget. A hidden `open` also records its salt and publishes `ChannelApproved` for a channel that does not exist. The four `known_gap_*` tests in `contracts/channel-guard/src/test.rs` pin this behaviour. A fix needs new contract code, in the guard or in the account ([docs/MAINNET.md](docs/MAINNET.md), step 2). A report that turns this gap into lost money, or into a payment to someone the owner did not approve, is in scope.
- **Rust advisories.** On 2026-12-25 the OSV API listed advisories for 5 of the 219 registry crates in `Cargo.lock`: chrono, crypto-bigint, curve25519-dalek, heapless and paste. Only heapless 0.8.0 is in the dependency tree of the deployed wasm (`cargo tree --target wasm32v1-none -e normal`), through soroban-sdk 28 and stellar-strkey 0.0.16, which uses only its `String` and `Vec` of bytes, not the parts the advisories affect.

## Rules

Test only with your own testnet accounts. Never send mainnet funds or mainnet secret keys to any part of this project.
