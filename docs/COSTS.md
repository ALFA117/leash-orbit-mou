# What each step costs on testnet

Network fees of every on-chain step of Leash Orbit Mou, for the current deployment (channel-guard v6, `deployments/testnet.json`), and the number of paid requests after which a payment channel costs less in fees than paying on chain for every request (x402 `exact`).

Every number below is copied from one run of `pnpm costs`:

- **Run:** 2026-12-23 03:53:15 UTC (2026-12-22 21:53 in Mexico City), ledger 6394867, Stellar testnet.
- **Deployment:** channel-guard `CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X`, Pepe's account `CCPRJCZO64T7F3NMDBLZ4GNTCF7TS3PS4BZFFOD2KHIGEKF5RXOOITYU`.
- **Units:** 1 XLM = 10,000,000 stroops. Testnet XLM has no price, so nothing here is in dollars.

Testnet costs move from day to day, so a new run will print different numbers. Run it yourself and compare.

## Run it

```bash
pnpm costs          # tables
pnpm costs --json   # the same numbers as JSON
```

It needs `.env.testnet` and `.env.testnet.vouchers`, which `./scripts/run.sh` or `./scripts/deploy-testnet.sh` writes. It reads `.env.testnet.provider` only for the G-to-G row, which signs as the provider; without that file, that row says it was not simulated. It submits nothing. It takes about a minute, mostly Horizon and RPC lookups.

## Method

Each number is marked as one of two kinds.

**Simulated.** This is what each step would cost now. The script builds the real call for the current deployment, signs its auth entries with the real keys (the agent's key through rule 1, the voucher key for the provider's close), and sends it to Soroban RPC `simulateTransaction`. It never sends a transaction, so no fee is paid and no state changes. The resource fee is the simulation's `minResourceFee`. The inclusion fee is taken as 100 stroops, or 200 when an x402 facilitator wraps the payment in a fee bump. In this run the network's Soroban inclusion fee was min 100, p50 100, p90 100, max 200.

**Recorded.** These are transactions that already ran. The script collects every hash in `web/proof.json`, `interop/x402/result-testnet.json` and `interop/sak/result-testnet.json`, every `/tx/` link in `docs/MPP-INTEROP.md`, and the transaction of every `channel_approved` event the current guard emitted for Pepe within RPC retention. It reads `fee_charged` and `successful` from Horizon. For transactions still inside RPC retention (about 7 days on testnet), it also splits the fee using RPC `getTransaction`, from `soroban_meta.ext.v1` in the result meta: non-refundable, refundable, and the rent inside refundable. The script prices only these calls: `open`, `top_up`, `close`, `settle`, `close_start`, `refund`, and `transfer` to a G account. It leaves out deploys, owner setters, trustlines and friendbot, 26 transactions in this run.

## Simulated now (nothing submitted)

The open channel the simulations used was `CAYVFQ3Z7WOMGD6LNGQTXXXRNLTXXQF2NB4BUJRKOMVWRNEGU223QZ2A`, Pepe's newest open v6 channel at the time of the run.

| Step | Paid by | Resource fee | Inclusion | Total (stroops) | Total (XLM) | Call |
|---|---|---:|---:|---:|---:|---|
| Channel open (smart account, through the guard) | agent's submitter | 420,120 | 100 | 420,220 | 0.0420220 | 0.05 USDC to the provider, refund wait 12 |
| `top_up` (smart account, through the guard) | agent's submitter | 24,076 | 100 | 24,176 | 0.0024176 | 0.01 USDC |
| Close by provider (with a voucher) | provider | 30,794 | 100 | 30,894 | 0.0030894 | cashes 0.001 USDC, the rest goes back to Pepe |
| `close_start` (smart account, through the guard) | agent's submitter | 21,564 | 100 | 21,664 | 0.0021664 | |
| `refund` after the wait | agent's submitter | n/a | | n/a | n/a | not simulated: `#2 NotClosed`, see below |
| Direct merchant payment (smart account, v6) | x402 facilitator | 19,519 | 200 | 19,719 | 0.0019719 | 0.01 USDC to the approved merchant |
| G-to-G USDC transfer (x402 `exact` shape) | x402 facilitator | 16,592 | 200 | 16,792 | 0.0016792 | 0.01 USDC, signed auth entry |

A `refund` only works 12 ledgers after a `close_start`, and one simulation cannot build on another. On an open channel, the channel contract refuses it with `#2 NotClosed`. The recorded refunds below stand in for it: 12,197 to 12,350 stroops.

A simulation gives the whole resource fee, rent included, but does not show the rent on its own.

## Recorded on testnet

All rows were `successful: true` on Horizon. The script prints 41 priced transactions. These are the ones inside RPC retention, so their fee split is known. "Created/renewed" counts the ledger entries the transaction created, and the existing entries whose time to live it extended. An extension pays rent ahead of time.

| Date (UTC) | Step | Account | Transaction | `fee_charged` | XLM | Rent in it | Created/renewed |
|---|---|---|---|---:|---:|---:|---|
| 2026-12-17 02:05 | open | v4 | [`24c89d68…`](https://stellar.expert/explorer/testnet/tx/24c89d687f886b02aec437829a5a4a311ab81c92051e95d9ef01ab2e27e3d298) | 2,075,189 | 0.2075189 | 2,050,846 | 4/3 |
| 2026-12-17 02:05 | top_up | v4 | [`c7683c60…`](https://stellar.expert/explorer/testnet/tx/c7683c600f21697354ca816527103aca61921ec656608565156f202f22af8eae) | 18,571 | 0.0018571 | 1,374 | 1/0 |
| 2026-12-17 02:05 | close by provider | provider | [`1ef18c39…`](https://stellar.expert/explorer/testnet/tx/1ef18c39c38ffb09a3f2c736e5f56444952d49c4f0feef8c7edcf5d64f8cdf32) | 63,618 | 0.0063618 | 51,670 | 0/0 |
| 2026-12-19 04:10 | open | v5 | [`c7d8da18…`](https://stellar.expert/explorer/testnet/tx/c7d8da1854123f679307e6cd1c8f3c671b78715cb0b7651e1dc69765b8f53774) | 7,986,175 | 0.7986175 | 7,961,547 | 6/3 |
| 2026-12-19 04:11 | close_start | v5 | [`046ced13…`](https://stellar.expert/explorer/testnet/tx/046ced13017871d78be3d08188c533ced1bfd741d3c619afd581f683401625f2) | 42,998 | 0.0042998 | 34,748 | 1/0 |
| 2026-12-19 11:33 | open | v5 | [`4f543596…`](https://stellar.expert/explorer/testnet/tx/4f543596d45420a2adbd9f8b3c4d33c6a0aa1e29501ac0672a4aa3bb1b41f2b4) | 2,676,623 | 0.2676623 | 2,651,982 | 4/0 |
| 2026-12-19 11:33 | close by provider (MPP SDK) | provider | [`df7a9efa…`](https://stellar.expert/explorer/testnet/tx/df7a9efa427f9d6094737ece2fcdeec67ad9d8f3f2e65e23b820c4fc3a26fb44) | 82,239 | 0.0082239 | 70,297 | 0/0 |
| 2026-12-20 03:57 | open | v5 | [`2e012125…`](https://stellar.expert/explorer/testnet/tx/2e012125dc7ac6e048635d0bc550bfef2722b6ae882f575e9922046690ac0a09) | 2,867,579 | 0.2867579 | 2,842,938 | 4/0 |
| 2026-12-20 03:57 | close by provider (MPP SDK) | provider | [`cf7bc350…`](https://stellar.expert/explorer/testnet/tx/cf7bc3506bae44e7f409c18571d6a281c9712642bda5562099abf3a4762bee6b) | 87,312 | 0.0087312 | 75,368 | 0/0 |
| 2026-12-22 04:28 | G-to-G transfer, x402 public facilitator | G account | [`877e15fc…`](https://stellar.expert/explorer/testnet/tx/877e15fc64bfba506fd8e918e126fcb35bb0b212e4d04814afe31ea0b4a01251) | 11,888 | 0.0011888 | 1,483 | 1/0 |
| 2026-12-22 04:55 | refund | SAK wallet, v5 guard | [`c7b4390c…`](https://stellar.expert/explorer/testnet/tx/c7b4390c2aca984a3188c91c1df13ab862a927c8c1ff5f6d2366f1705fb9f5f5) | 12,350 | 0.0012350 | 1,473 | 1/0 |
| 2026-12-22 05:15 | open | v6 | [`6b9b2fc8…`](https://stellar.expert/explorer/testnet/tx/6b9b2fc8e599e1382065503adc804ebca57f307a797cb7518eebc33f7c2ccac6) | 6,172,595 | 0.6172595 | 6,147,344 | 5/3 |
| 2026-12-22 05:17 | merchant payment, x402 public facilitator | v6 | [`709ead3d…`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e) | 14,809 | 0.0014809 | 1,473 | 1/0 |
| 2026-12-23 03:52 | open | v6 | [`119342ce…`](https://stellar.expert/explorer/testnet/tx/119342ce8177e9cbcf7ff485f272a6c24d729fb341ef21f40d11f69e3aac4943) | 364,122 | 0.0364122 | 338,864 | 4/0 |

Ranges per step, over all 41 recorded transactions (v1 to v6):

| Step | Count | Min (stroops) | Max (stroops) | Min XLM | Max XLM |
|---|---:|---:|---:|---:|---:|
| open | 16 | 364,122 | 11,668,833 | 0.0364122 | 1.1668833 |
| top_up | 1 | 18,571 | 18,571 | 0.0018571 | 0.0018571 |
| close by provider | 9 | 28,752 | 87,312 | 0.0028752 | 0.0087312 |
| close_start | 8 | 23,440 | 58,509 | 0.0023440 | 0.0058509 |
| refund | 3 | 12,197 | 12,350 | 0.0012197 | 0.0012350 |
| merchant payment (v6) | 1 | 14,809 | 14,809 | 0.0014809 | 0.0014809 |
| G-to-G transfer (x402) | 3 | 11,734 | 11,888 | 0.0011734 | 0.0011888 |

## Why the price of an open moves

Almost all of an open's fee is rent. Three things change it:

1. **Renewals.** The guard and the token renew an entry only when its time to live runs low. channel-guard renews its records when they have less than 7 days left (see [USE-CHANNEL-GUARD.md](USE-CHANNEL-GUARD.md), section 9). The open that renews entries pays rent ahead for every open after it. The v6 open on 2026-12-22 renewed 3 existing entries and paid 6,147,344 stroops of rent. The v6 open on 2026-12-23 renewed none and paid 338,864. The two v5 opens with renewals cost 7,986,175 and 11,668,833 (SAK wallet). The v5 opens without renewals cost 2,676,623 and 2,867,579.
2. **The day.** Testnet's rent rate moves with the size of the ledger state. The two v5 opens on 2026-12-19 and 2026-12-20 made the same changes (4 created, 0 renewed), and the second paid 7.2% more rent (2,651,982, then 2,842,938).
3. **The contract version.** Without renewals, the v6 open cost 364,122 stroops and the v5 opens about 2.7 to 2.9 million. v6 records live 30 days (CHANGELOG, `a901c37`). That is probably part of the difference, but the script does not measure it per entry.

The simulation matched the recorded v6 open closely. The 2026-12-23 open with no renewals was charged 364,122 stroops. The simulation, about 30 seconds later, asked for 420,220. Simulations ask for a bit more than the network ends up charging, because the network refunds the unused refundable part. The same holds for the G-to-G payment: 16,792 simulated, 11,734 to 11,888 recorded.

## Break-even: channel against one payment per request

A channel costs one open and one close. Every request in between is paid with a voucher signed off chain, which costs no fee. With x402 `exact`, every request is one on-chain transfer. The break-even is the channel's fees divided by one payment's fee, rounded up. Each `top_up` adds about 24,000 stroops to the channel's side.

| Basis | Channel fees (open + close by provider) | Per-request payment | Per-request fee | Break-even (requests) |
|---|---:|---|---:|---:|
| Simulated now | 451,114 (0.0451114 XLM) | G-to-G transfer, x402 `exact` shape | 16,792 | **27** |
| Simulated now | 451,114 (0.0451114 XLM) | v6 direct merchant payment | 19,719 | **23** |
| Simulated channel, recorded payment | 451,114 (0.0451114 XLM) | x402 `exact`, `877e15fc…` (2026-12-22) | 11,888 | **38** |
| Recorded v6 open, 2026-12-23, no renewals | 451,434 (0.0451434 XLM) | x402 `exact`, `877e15fc…` | 11,888 | **38** |
| Recorded v6 open, 2026-12-22, 3 renewals | 6,259,907 (0.6259907 XLM) | x402 `exact`, `877e15fc…` | 11,888 | **527** |
| Recorded v5 opens, 2026-12-19 and 2026-12-20, no renewals | 2,763,935 and 2,954,891 | x402 `exact`, `877e15fc…` | 11,888 | **233** and **249** |
| Recorded v5 open, 2026-12-19, 3 renewals | 8,073,487 (0.8073487 XLM) | x402 `exact`, `877e15fc…` | 11,888 | **680** |

The recorded rows add the latest recorded close by provider, `cf7bc350…` (2026-12-20, 87,312 stroops), because no close by provider has been recorded on v6 yet. The earlier estimate of about 224 payments came from v5-era opens. On v6, when the open does not renew entries, the break-even is a few dozen requests. When it does renew them, it is a few hundred. A renewed record lasts 30 days and is renewed again only when less than 7 days are left. So renewals come about every three weeks per entry, and their cost spreads over every open in that time.

A real example: in the recorded run of 2026-12-14, Mexico City time (`web/proof.json`), 143 vouchers were paid with one open and one close, 0.138 XLM in fees. At the x402 fee recorded on 2026-12-22, 143 separate payments would cost 143 × 11,888 = 1,699,984 stroops (0.17 XLM). That run's channel came out ahead even then. That run's open cost 1,334,884 stroops (`510a6ec6…`). The v6 open of 2026-12-23 cost about a quarter of that.

## Caveats

- **Testnet rent changes day to day,** and with every renewal. Treat every figure as a sample from the date above, not a constant. Run `pnpm costs` again before you rely on a number.
- **Mainnet is different.** Rent and resource prices are set by network configuration and ledger size. Inclusion fees rise when the network is busy. XLM has a market price. None of the numbers here is a mainnet quote.
- **Who pays.** Pepe's opens, top-ups, `close_start` and refunds are paid by the agent's submitter, a separate G account that is never a signer on the smart account. The provider pays its own close. In x402, the facilitator pays the fee, so the payer pays no XLM. The public x402.org facilitator sponsored `877e15fc…` and `709ead3d…`. A facilitator refuses a payment whose simulated fee is above its ceiling, which is 50,000 stroops by default in `@x402/stellar` (the public one does not publish its own). Both payment rows here are under 20,000.
- **Fees only.** The break-even compares network fees. It leaves out the USDC paid for the answers, which is the same either way. It also leaves out the deposit a channel locks until it closes.
- **Direct payments renew nothing.** A v6 merchant payment extends no storage, so an agent that only pays merchants needs someone to call `keep_alive` every few weeks. That call's rent is not in this sheet.
- **Simulated `refund`** cannot be priced on an open channel (see above). The recorded refunds, 12,197 to 12,350 stroops, are on earlier versions.
- **Shared testnet.** Other runs open and close Pepe's channels. The script picks the newest open channel it finds, so another run may use a different channel and print slightly different numbers.
