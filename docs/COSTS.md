# What each step costs on testnet

Network fees of every on-chain step of Leash Orbit Mou, for the current deployment (channel-guard v6, `deployments/testnet.json`), and the number of paid requests after which a payment channel costs less in fees than paying on chain for every request (x402 `exact`).

The tables of fees below are copied from one run of `pnpm costs` (the rows and paragraphs marked 2026-12-24 or 25 December are newer):

- **Run:** 2026-12-23 04:05:27 UTC (2026-12-22 22:05 in Mexico City), ledger 6395013, Stellar testnet.
- **Deployment:** channel-guard `CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X`, Pepe's account `CCPRJCZO64T7F3NMDBLZ4GNTCF7TS3PS4BZFFOD2KHIGEKF5RXOOITYU`.
- **Units:** 1 XLM = 10,000,000 stroops. Testnet XLM has no price. [Economics at real prices](#economics-at-real-prices) reads these fees in dollars, at the price of mainnet XLM on one stated date.

Testnet costs move from day to day, so a new run will print different numbers. Run it yourself and compare.

The dollar economics use one basis, newer than this run: the open and close recorded in the v6 headline run of 2026-12-24 (375,469 stroops). See [Fixed cost per channel](#fixed-cost-per-channel).

## Run it

```bash
pnpm costs --setup-payer   # once: creates the comparison payer for the G-to-G row
pnpm costs                 # tables
pnpm costs --json          # the same numbers as JSON
```

It needs `.env.testnet` and `.env.testnet.vouchers`, which `./scripts/run.sh` or `./scripts/deploy-testnet.sh` writes. It never reads the owner's or the provider's key.

The G-to-G row needs a comparison payer: a fresh testnet G account that belongs to no role of the product, kept in `$LEASH_DATA_DIR/costs-payer.json`. `--setup-payer` creates it: friendbot, then one transaction that adds the USDC trustline and swaps 5 testnet XLM for USDC on the testnet DEX. This is the only mode that submits anything, and only from that fresh account. For this run it sent [`7ef06b74…`](https://stellar.expert/explorer/testnet/tx/7ef06b747dad6f24ddb5d65f4a445728742b1c0269fca47fb278c25440fee848) (payer `GBSZUTYJTMQLJYW7OGY3H4X277X7BOHD7EAZMWJJPBYK7F6YJWIXG4E6`, funded by friendbot in [`8b8a7a87…`](https://stellar.expert/explorer/testnet/tx/8b8a7a8712dc942a84c561d531fdbdaee540095e9d5bee9bdd4bcb2c8df0e452)). Without the payer file, the G-to-G row says it was not simulated.

`pnpm costs` itself submits nothing. It takes about a minute, mostly Horizon and RPC lookups.

## Method

Each number is marked as one of two kinds.

**Simulated.** This is what each step would cost now. The script builds the real call for the current deployment, signs its auth entries with the real keys (the agent's key through rule 1, the voucher key for the provider's close, the comparison payer for the G-to-G row), and sends it to Soroban RPC `simulateTransaction`. It never sends a transaction, so no fee is paid and no state changes. The signatures are real, though, and the RPC receives them, so anyone who sees the request could submit them. To keep that window short, every auth entry expires 2 ledgers (about 10 seconds) after it is signed, just enough for the simulation that follows. The resource fee is the simulation's `minResourceFee`. The inclusion fee is taken as 100 stroops, or 200 when an x402 facilitator wraps the payment in a fee bump. In this run the network's Soroban inclusion fee was min 100, p50 100, p90 100, max 200.

**Recorded.** These are transactions that already ran. The script collects every hash in `web/proof.json`, `interop/x402/result-testnet.json` and `interop/sak/result-testnet.json`, every `/tx/` link in `docs/MPP-INTEROP.md`, and the transaction of every `channel_approved` event the current guard emitted for Pepe within RPC retention. It reads `fee_charged` and `successful` from Horizon. For transactions still inside RPC retention (about 7 days on testnet), it also splits the fee using RPC `getTransaction`, from `soroban_meta.ext.v1` in the result meta: non-refundable, refundable, and the rent inside refundable. The script prices only these calls: `open`, `top_up`, `close`, `settle`, `close_start`, `refund`, and `transfer` to a G account. It leaves out deploys, owner setters, trustlines and friendbot, 26 transactions in this run.

## Simulated now (nothing submitted)

The open channel the simulations used was `CDL7UVAS26PQX4Y4IXPHRWH4TIMPWNM3MVCIJ2J4GZDUIJF7V5J6VC42`, the newest open and funded v6 channel of Pepe's at the time of the run (the one `6b9b2fc8…` opened).

| Step | Paid by | Resource fee | Inclusion | Total (stroops) | Total (XLM) | Call |
|---|---|---:|---:|---:|---:|---|
| Channel open (smart account, through the guard) | agent's submitter | 424,151 | 100 | 424,251 | 0.0424251 | 0.05 USDC to the provider, refund wait 12 |
| `top_up` (smart account, through the guard) | agent's submitter | 24,074 | 100 | 24,174 | 0.0024174 | 0.01 USDC |
| Close by provider (with a voucher) | provider | 29,047 | 100 | 29,147 | 0.0029147 | cashes 0.001 USDC, the rest goes back to Pepe |
| `close_start` (smart account, through the guard) | agent's submitter | 20,720 | 100 | 20,820 | 0.0020820 | |
| `refund` after the wait | agent's submitter | n/a | | n/a | n/a | not simulated, see below |
| Direct merchant payment (smart account, v6) | x402 facilitator | 19,520 | 200 | 19,720 | 0.0019720 | 0.01 USDC to the approved merchant |
| G-to-G USDC transfer (x402 `exact` shape) | x402 facilitator | 16,592 | 200 | 16,792 | 0.0016792 | 0.01 USDC from the comparison payer to the same merchant, signed auth entry |

A `refund` only works once a `close_start`'s wait is over, and one simulation cannot build on another. So the script simulates it only on a channel of Pepe's that is already past its wait and still holds money. In this run there was none, so the row is empty. On chain, v6 refunds cost 12,595 to 12,602 stroops: [`9c654dfd…`](https://stellar.expert/explorer/testnet/tx/9c654dfd505537796a400cddee15a403e945f788e2ae59f0849f5a3324c8dc3e) (12,602, 2026-12-23) and the [25 December runs](#v6-fees-25-december-runs). The refunds in this run's table below, 12,197 to 12,350 stroops, are from v1, v3 and the v5 SAK wallet.

A simulation gives the whole resource fee, rent included, but does not show the rent on its own.

## Recorded on testnet

All rows were `successful: true` on Horizon. The script prints 41 priced transactions. The table below lists all 19 of them that were inside RPC retention, so their fee split is known; the other 22 (2026-12-14 and 2026-12-15) show only `fee_charged` and are in the per-step ranges. "Created/renewed" counts the ledger entries the transaction created, and the existing entries whose time to live it extended. An extension pays rent ahead of time.

| Date (UTC) | Step | Account | Transaction | `fee_charged` | XLM | Rent in it | Created/renewed |
|---|---|---|---|---:|---:|---:|---|
| 2026-12-17 02:05 | open | v4 | [`24c89d68…`](https://stellar.expert/explorer/testnet/tx/24c89d687f886b02aec437829a5a4a311ab81c92051e95d9ef01ab2e27e3d298) | 2,075,189 | 0.2075189 | 2,050,846 | 4/3 |
| 2026-12-17 02:05 | top_up | v4 | [`c7683c60…`](https://stellar.expert/explorer/testnet/tx/c7683c600f21697354ca816527103aca61921ec656608565156f202f22af8eae) | 18,571 | 0.0018571 | 1,374 | 1/0 |
| 2026-12-17 02:05 | close by provider | provider | [`1ef18c39…`](https://stellar.expert/explorer/testnet/tx/1ef18c39c38ffb09a3f2c736e5f56444952d49c4f0feef8c7edcf5d64f8cdf32) | 63,618 | 0.0063618 | 51,670 | 0/0 |
| 2026-12-19 04:10 | open | v5 | [`c7d8da18…`](https://stellar.expert/explorer/testnet/tx/c7d8da1854123f679307e6cd1c8f3c671b78715cb0b7651e1dc69765b8f53774) | 7,986,175 | 0.7986175 | 7,961,547 | 6/3 |
| 2026-12-19 04:11 | close_start | v5 | [`046ced13…`](https://stellar.expert/explorer/testnet/tx/046ced13017871d78be3d08188c533ced1bfd741d3c619afd581f683401625f2) | 42,998 | 0.0042998 | 34,748 | 1/0 |
| 2026-12-19 04:11 | close by provider | provider | [`e847f453…`](https://stellar.expert/explorer/testnet/tx/e847f453e495c8a9d72f44a9de6326d519b00d565eb538aba61de86a5547f058) | 47,853 | 0.0047853 | 35,904 | 0/0 |
| 2026-12-19 11:33 | open | v5 | [`4f543596…`](https://stellar.expert/explorer/testnet/tx/4f543596d45420a2adbd9f8b3c4d33c6a0aa1e29501ac0672a4aa3bb1b41f2b4) | 2,676,623 | 0.2676623 | 2,651,982 | 4/0 |
| 2026-12-19 11:33 | close by provider (MPP SDK) | provider | [`df7a9efa…`](https://stellar.expert/explorer/testnet/tx/df7a9efa427f9d6094737ece2fcdeec67ad9d8f3f2e65e23b820c4fc3a26fb44) | 82,239 | 0.0082239 | 70,297 | 0/0 |
| 2026-12-20 03:57 | open | v5 | [`2e012125…`](https://stellar.expert/explorer/testnet/tx/2e012125dc7ac6e048635d0bc550bfef2722b6ae882f575e9922046690ac0a09) | 2,867,579 | 0.2867579 | 2,842,938 | 4/0 |
| 2026-12-20 03:57 | close by provider (MPP SDK) | provider | [`cf7bc350…`](https://stellar.expert/explorer/testnet/tx/cf7bc3506bae44e7f409c18571d6a281c9712642bda5562099abf3a4762bee6b) | 87,312 | 0.0087312 | 75,368 | 0/0 |
| 2026-12-20 03:58 | G-to-G transfer, x402 public facilitator | G account | [`1fa58d37…`](https://stellar.expert/explorer/testnet/tx/1fa58d37d600f00590be904348c253a3b1d2ad58eb7bb0a1ce45f7e6e3eb5d64) | 11,834 | 0.0011834 | 1,429 | 1/0 |
| 2026-12-20 03:58 | G-to-G transfer, x402 local facilitator, no fee bump | G account | [`64645e9b…`](https://stellar.expert/explorer/testnet/tx/64645e9be23d8a14c9305ca7e4ada2c2914e2b33cb0febdcb5c896cfeb9fb35f) | 11,734 | 0.0011734 | 1,429 | 1/0 |
| 2026-12-22 04:28 | G-to-G transfer, x402 public facilitator | G account | [`877e15fc…`](https://stellar.expert/explorer/testnet/tx/877e15fc64bfba506fd8e918e126fcb35bb0b212e4d04814afe31ea0b4a01251) | 11,888 | 0.0011888 | 1,483 | 1/0 |
| 2026-12-22 04:53 | open | SAK wallet, v5 guard | [`88ae2dc6…`](https://stellar.expert/explorer/testnet/tx/88ae2dc6bfcdad7bdc0994ffd4d1b76f0326d7367bb79d7f6dc94a11884572a8) | 11,668,833 | 1.1668833 | 11,644,198 | 6/3 |
| 2026-12-22 04:53 | close_start | SAK wallet, v5 guard | [`6b153100…`](https://stellar.expert/explorer/testnet/tx/6b1531001fd3f86729e452aa3b7309ed2b28de89e8d7181e772f7187cb1947ed) | 58,509 | 0.0058509 | 50,259 | 1/0 |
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

### v6 fees, 25 December runs

The headline figure (375,469 stroops) is one open and one close. The runs of 2026-12-25 in [evidence/testing/live.md](evidence/testing/live.md) repeat each step on two fresh v6 deployments. We read the 124 transactions of those two deployments linked there from Horizon (`fee_charged`) and grouped them by the contract function each one called. The table has the 67 channel steps; the other 57 are the deploys, the owner's calls, transfers and setup, and the 2 repeat closes noted below:

| Step | Count | Min (stroops) | Median (stroops) | Max (stroops) |
|---|---:|---:|---:|---:|
| open | 30 | 322,354 | 322,357 | 430,291 |
| top_up | 2 | 18,980 | 18,982 | 18,984 |
| close by provider | 11 | 22,444 | 22,446 | 22,448 |
| close_start | 13 | 15,024 | 15,025 | 15,026 |
| refund | 11 | 12,595 | 12,598 | 12,599 |

- **A normal channel** (median open + close): 344,803 stroops, about $0.0040 at the price in [Economics](#economics-at-real-prices). Break-even against x402 at 11,888: 30 payments.
- **The provider vanishes** (median open + `close_start` + refund): 349,980 stroops, about $0.0041.
- **The one dearer open** (430,291) created 5 ledger entries; the other 29 created 4.
- **Not in the table: the first open of each deployment,** because live.md does not link them: `0f7eda42…` (669,237 stroops) and [`8d013761…`](https://stellar.expert/explorer/testnet/tx/8d013761622dd2d6ba07aca88117b0d9d2617ac2fa59332a97a922db78f82c26) (669,235). Each created 5 entries and extended 3 (RPC `getTransaction`), and cost about twice the median. Expect that for the first channel of a new account.
- None of these 30 opens renewed old account records (RPC `getTransaction`: 0 entries extended in all 30). The 2026-12-22 open that did cost 6,172,595, and the first [market-price open](evidence/market-run/README.md) of 2026-12-25, 669,228. The 2 repeat closes that moved nothing (2,802 each) are left out.

375,469 stays the basis everywhere else in this sheet.

## Why the price of an open moves

Almost all of an open's fee is rent. Three things change it:

1. **Renewals, and the first open's extra records.** The open that extends existing entries pays rent ahead for every open after it. We decoded the result meta of the expensive opens (RPC `getTransaction`, then `stellar xdr decode`) to see which entries they touched:
   - The v6 open on 2026-12-22 (`6b9b2fc8…`, 6,147,344 stroops of rent) extended 3 entries of Pepe's smart account itself: its `SignerData` (rule 1), `ContextRuleData` (rule 1) and `PolicyData` (rule 0). These belong to the OpenZeppelin smart account, not to channel-guard or the token. It also created 5 entries, one more than the next open: the first `ProviderSpend` record of the guard, which later opens only update.
   - The v6 open on 2026-12-23 (`119342ce…`, 338,864 stroops of rent) extended nothing and created 4 entries: the channel, its USDC balance, the guard's `Channel` record and the auth nonce.
   - The v5 open on 2026-12-19 (`c7d8da18…`, 7,961,547) shows the same pattern: it extended the same 3 smart-account entries and created 6 entries, among them the guard's first `Spend` and `ProviderSpend` records. The SAK wallet's open (`88ae2dc6…`, 11,644,198) is also 6 created and 3 extended; we did not decode which ones.
   - The v5 opens without extensions cost 2,676,623 and 2,867,579.

   So the expensive opens pay for both: rent ahead on the smart account's records, and one or two records that only the first open creates. The script counts created and extended entries per transaction; it does not price each entry, so it cannot say how the rent splits between the two. This does not explain the whole price of the 2026-12-22 open: two opens of 2026-12-25 also created 5 entries and extended 3, and cost about 669,000 stroops. We have not explained that difference.
2. **The day.** Testnet's rent rate moves with the size of the ledger state. The two v5 opens on 2026-12-19 and 2026-12-20 made the same changes (4 created, 0 extended), and the second paid 7.2% more rent (2,651,982, then 2,842,938).
3. **The contract version.** Without extensions, the v6 open cost 364,122 stroops and the v5 opens about 2.7 to 2.9 million. v6 records live 30 days (CHANGELOG, `a901c37`). That is probably part of the difference, but the script does not measure it per entry.

The simulation was close to the recorded v6 open. The 2026-12-23 open with no extensions was charged 364,122 stroops. The simulation in this run, about 13 minutes later, asked for 424,251. Simulations ask for a bit more than the network ends up charging, because the network refunds the unused refundable part. The same holds for the G-to-G payment: 16,792 simulated, 11,734 to 11,888 recorded.

## Break-even: channel against one payment per request

A channel costs one open and one close. Every request in between is paid with a voucher signed off chain, which costs no fee. With x402 `exact`, every request is one on-chain transfer. The break-even is the channel's fees divided by one payment's fee, rounded up. Each `top_up` adds about 24,000 stroops to the channel's side.

| Basis | Channel fees (open + close by provider) | Per-request payment | Per-request fee | Break-even (requests) |
|---|---:|---|---:|---:|
| Simulated now | 453,398 (0.0453398 XLM) | G-to-G transfer, x402 `exact` shape | 16,792 | **28** |
| Simulated now | 453,398 (0.0453398 XLM) | v6 direct merchant payment | 19,720 | **23** |
| Simulated channel, recorded payment | 453,398 (0.0453398 XLM) | x402 `exact`, `877e15fc…` (2026-12-22) | 11,888 | **39** |
| Recorded v6 open + recorded v6 close, 2026-12-24 (headline run, computed by hand, see below) | 375,469 (0.0375469 XLM) | x402 `exact`, `877e15fc…` | 11,888 | **32** |
| Recorded v6 open, 2026-12-23, no extensions | 393,269 (0.0393269 XLM) | x402 `exact`, `877e15fc…` | 11,888 | **34** |
| Recorded v6 open, 2026-12-22, 3 extensions | 6,201,742 (0.6201742 XLM) | x402 `exact`, `877e15fc…` | 11,888 | **522** |
| Recorded v5 opens, 2026-12-19 and 2026-12-20, no extensions | 2,705,770 and 2,896,726 | x402 `exact`, `877e15fc…` | 11,888 | **228** and **244** |
| Recorded v5 open, 2026-12-19, 3 extensions | 8,015,322 (0.8015322 XLM) | x402 `exact`, `877e15fc…` | 11,888 | **675** |

The recorded rows add one close by provider to each open. At the time of this run (2026-12-23) no close by provider had been recorded on a v6 channel, so the script used the simulated v6 close of this run, 29,147 stroops. One has been recorded since: [`7c27ec1b…`](https://stellar.expert/explorer/testnet/tx/7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020), 2026-12-24 20:18 UTC, `fee_charged` 22,446 on Horizon. The next run of the script uses it, because it takes the latest recorded v6 close when there is one. With no recorded and no simulated v6 close, it uses the median of the recorded closes, not the latest one: the latest one at the time of this run, `cf7bc350…`, went through the MPP SDK and cost 87,312, three times the simulated v6 close. The row marked *headline run* is not from the 2026-12-23 run: it adds that close to its own open, [`c42a14e8…`](https://stellar.expert/explorer/testnet/tx/c42a14e89cd593e074df2daf5ed638ac9e56cf21692cb31e47bdbbe53552d54c) (353,023, 2026-12-24 20:17 UTC), both read from Horizon `fee_charged`; 375,469 / 11,888 rounded up is 32.

The earlier estimate of about 224 payments came from v5-era opens. On v6, the break-even was a few dozen requests with the opens of 23 to 25 December on this page: 32 on the recorded open and close of 2026-12-24 (that open also extended 3 records, by about 2.6 days), and 59 on the first market-price run of 2026-12-25 (5 entries created, 3 extended). It is 522 with the open of 2026-12-22, which also created 5 entries and extended 3 but cost about 9 times as much; we have not explained that difference. Extensions are rent paid ahead, so their cost spreads over every open until the records run low again.

A real example: in the recorded run of 2026-12-14, Mexico City time (`web/proof.json`), 143 vouchers were paid with one open and one close, 0.138 XLM in fees. At the x402 fee recorded on 2026-12-22, 143 separate payments would cost 143 × 11,888 = 1,699,984 stroops (0.17 XLM). That run's channel came out ahead even then. That run's open cost 1,334,884 stroops (`510a6ec6…`). The v6 open of 2026-12-23 cost about a quarter of that.

## Economics at real prices

Testnet XLM has no price. This section reads the fees above in dollars, at the market price of mainnet XLM on one date. The fees are still the testnet fees measured above, not a mainnet quote (see [Caveats](#caveats)).

- **XLM price:** $0.117294, from the CoinGecko simple price API (`https://api.coingecko.com/api/v3/simple/price?ids=stellar,usd-coin&vs_currencies=usd`), last updated 2026-12-24 19:50:02 UTC. Coinbase's spot price (`https://api.coinbase.com/v2/prices/XLM-USD/spot`) gave $0.117169 a few seconds later. The same CoinGecko call gave USDC at $0.99979; below, 1 USDC = $1.
- **Token prices:** in USDC base units per output token. 1 base unit = 0.0000001 USDC, so a price of N base units is N × $0.10 per million tokens.
- **Answer size:** 500 output tokens, a round number for one chat answer.

### Fixed cost per channel

**Basis, used everywhere below:** the open and the close of the v6 headline run of 2026-12-24, both recorded on testnet and read from Horizon `fee_charged`: open [`c42a14e8…`](https://stellar.expert/explorer/testnet/tx/c42a14e89cd593e074df2daf5ed638ac9e56cf21692cb31e47bdbbe53552d54c) 353,023 + provider's close [`7c27ec1b…`](https://stellar.expert/explorer/testnet/tx/7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020) 22,446 = **375,469 stroops = 0.0375469 XLM, about $0.0044** at $0.117294 per XLM. `web/proof.json` lists both, with `feesXlm` 0.0375469.

This cost is paid once per channel, whatever the token price. Its share of the money paid is the fee divided by the value the channel carried before it closed (tokens × price). So the share falls with tokens per channel. At a fixed share, a lower price needs more tokens, but the same value: about 0.44 USDC of tokens through one channel for fees under 1%, at any price.

- **The recorded run:** 308 tokens at 1,000 base units, 0.0308 USDC. Fees were **14.30%** of that.
- **A 0.5 USDC channel spent to the end:** **0.88%**, at any price (5,000 tokens at 1,000 base units, 2.5 million at 2).

Tokens one channel must carry, from `pnpm costs:volume` (arithmetic only, it reads nothing from the network). Its output on 2026-12-24:

```text
Fixed cost per channel: 375,469 stroops = 0.0375469 XLM = $0.004404 at $0.117294/XLM
The fee is paid once per channel. Its share falls as one channel carries more tokens; at a fixed share, a lower price needs more tokens.

| Price per token | Tokens per channel for fees < 5% | Value | Tokens per channel for fees < 1% | Value | Fits in one 0.5 USDC channel (< 1%)? |
|---|---:|---:|---:|---:|---|
| 1,000 base units (demo default, $100 per million) | 881 | 0.0881 USDC | 4,405 | 0.4405 USDC | yes |
| 20 base units ($2 per million) | 44,041 | 0.088082 USDC | 220,202 | 0.440404 USDC | yes |
| 2 base units ($0.20 per million) | 440,403 | 0.0880806 USDC | 2,202,014 | 0.4404028 USDC | yes |

Checks against recorded and simple cases:
- recorded v6 run, 308 tokens at 1,000 base units (0.0308 USDC): fees = 14.30% of the value
- a 0.5 USDC channel spent to the end at 1000 base units (5,000 tokens): fees = 0.88%
- a 0.5 USDC channel spent to the end at 20 base units (250,000 tokens): fees = 0.88%
- a 0.5 USDC channel spent to the end at 2 base units (2,500,000 tokens): fees = 0.88%
```

`test/costs.test.ts` checks the same numbers. One recorded run passed the 5% line: on 2026-12-25 one channel carried 60,017 tokens at 20 base units ($2 per million), 0.120034 USDC, in 2 transactions, with fees of 344,785 stroops, **3.37%** of the value ([evidence](evidence/market-run/README.md)). An earlier run that day carried 37,161 tokens and paid 10.92%: its open cost about twice as much (669,228 stroops against 322,356), because it created one more ledger entry and paid rent for 3 older ones. No recorded run has reached 1%. The runs in `web/proof.json` list 31 to 308 tokens each. At a market-like price, fees under 1% need about 2.2 million tokens ($0.20 per million) or 220,000 ($2 per million) through one channel. Testnet fees and the XLM price move, so run it again with `pnpm costs:volume --fee <stroops> --xlm-usd <price>`.

### Fees in dollars

| Step | Stroops | XLM | USD |
|---|---:|---:|---:|
| **Channel open + close by provider: both recorded, v6 headline run of 2026-12-24 (the basis above)** | **375,469** | **0.0375469** | **$0.0044** |
| Channel open + close by provider: recorded v6 open of 2026-12-23 (no extensions) + simulated v6 close | 393,269 | 0.0393269 | $0.0046 |
| Channel open + close by provider: both simulated in this run | 453,398 | 0.0453398 | $0.0053 |
| Channel open + close by provider: recorded v6 open of 2026-12-22 (3 extensions) + simulated v6 close | 6,201,742 | 0.6201742 | $0.0727 |
| `top_up`, simulated | 24,174 | 0.0024174 | $0.00028 |
| One x402 `exact` payment, recorded (`877e15fc…`, G account to G account) | 11,888 | 0.0011888 | $0.00014 |
| Pepe's own x402 payment to a merchant through the leash, recorded (`709ead3d…`) | 14,809 | 0.0014809 | $0.00017 |

The comparisons below use the cheaper x402 payment (11,888), which favours x402.

### What one channel carries

Pepe opens channels with 0.5 USDC (`DEPOSIT_USDC`). The provider's price per output token is `PRICE_PER_TOKEN`, and Pepe refuses any provider above `MAX_PRICE_PER_TOKEN` before it pays for a single token. Both default to 1,000 base units. Write either base units (`2`) or USDC with a decimal point (`0.0000002`). A decimal point always means USDC, so `2.0` would be 2 USDC per token. Any value above 0.01 USDC per token (100,000 base units) is refused at start as a likely mistake, and each program logs the price it read. The gateway sizes top-ups at the price the provider last asked (before it has said one: at `MAX_PRICE_PER_TOKEN`, and one `DEPOSIT_USDC` at most). `pnpm agent` tops up once when less than one full answer at `MAX_PRICE_PER_TOKEN` is left, never by more than one `DEPOSIT_USDC`.

| Price per output token | Per million tokens | Tokens in 0.5 USDC | 500-token answers in 0.5 USDC |
|---|---:|---:|---:|
| 1,000 base units (the default, a demo price) | $100 | 5,000 | 10 |
| 2 base units | $0.20 | 2,500,000 | 5,000 |
| 1 base unit (the smallest price) | $0.10 | 5,000,000 | 10,000 |

### Overhead per payment: channel against one x402 transaction per answer

Overhead is network fees divided by the value of the tokens paid.

- **Channel.** The fees are fixed per channel and spread over everything it carries ([Fixed cost per channel](#fixed-cost-per-channel)). A 0.5 USDC channel spent to the end pays $0.0044 in fees on $0.50 of tokens: **0.88%**, at any token price. With the dearest v6 open recorded (2026-12-22, $0.0727 with a simulated close), it is 14.5% for that one channel.
- **x402, one transaction per answer.** Every answer pays $0.00014 in fees. A 500-token answer is worth $0.05 at $100 per million (fees **0.28%**), $0.0001 at $0.20 per million (fees **139%**), and $0.00005 at $0.10 per million (fees **279%**). At a market-like price, the fee of one transaction is larger than the answer it pays for.

**Break-even.** It compares fees only, so neither the XLM price nor the token price changes it: 375,469 / 11,888, rounded up, is **32 payments** (34 with the 2026-12-23 open and a simulated close, 39 with both simulated, 522 with the open of 2026-12-22). These are the same numbers as in the break-even table above.

What this means:

- **At the demo price, with 500-token answers, the channel loses to x402.** One 0.5 USDC channel holds only 10 answers of 500 tokens, under the 32-payment break-even. Ten x402 payments would cost $0.0014 in fees, the channel $0.0044. Both are under 1% of the value. The demo price makes channels look worse than they are.
- **At a market-like price, the channel wins by far.** At 2 base units ($0.20 per million), the same 0.5 USDC carries 5,000 answers. x402 would need 5,000 transactions, about $0.70 in fees, more than the $0.50 of tokens. The channel needs 2 transactions, $0.0044. That needs the volume: 2.2 million tokens through one channel for fees under 1%.
- **Recorded at $2 per million, the channel cost 18% of what x402 would.** 161 answers through one channel cost 344,785 stroops in fees. 161 x402 payments at 11,888 would cost 1,913,968 (calculated, not sent). As a share of the 0.120034 USDC paid: 3.37% against 18.70%.
- **Our recorded run beat x402, but its fees were 92% of the tokens' value.** Against 143 separate x402 payments, that run's channel came out ahead ([Break-even](#break-even-channel-against-one-payment-per-request), last paragraph). Measured against what the tokens were worth, it was too small to pay off. In the run of 2026-12-14, Mexico City time (`web/proof.json`), 143 vouchers paid for 176 tokens, 0.0176 USDC. Its two transactions cost 1,381,503 stroops: the open [`510a6ec6…`](https://stellar.expert/explorer/testnet/tx/510a6ec63c420659bcd729838eb69cc0e5194ac4db25cd451e04e4a918e3eb18) (1,334,884) and the close [`5fbdc112…`](https://stellar.expert/explorer/testnet/tx/5fbdc112bc71492c884f902bfc186a93432c7d5a579cb29d2b2c5d22cfed77ef) (46,619), from Horizon `fee_charged`. That is $0.0162 at the price above, 92% of what the tokens cost. Its open cost about 3.7 times the v6 open of 2026-12-23. At $0.20 per million, those 176 tokens would be worth $0.000035. A channel pays off only with volume: many answers, or long ones, on one channel. The recorded v6 run of 2026-12-24 was the same: 14.30% of 0.0308 USDC ([Fixed cost per channel](#fixed-cost-per-channel)).

### Our list price against open-model APIs

Output prices from OpenRouter's public model list (`https://openrouter.ai/api/v1/models`, fetched 2026-12-24 at about 19:52 UTC), for three small open models:

| Model | Input per million | Output per million | Our default output price, compared |
|---|---:|---:|---:|
| `meta-llama/llama-3.1-8b-instruct` | $0.02 | $0.04 | 2,500 times higher |
| `google/gemma-3-4b-it` | $0.05 | $0.10 | 1,000 times higher |
| `mistralai/ministral-8b-2512` | $0.15 | $0.15 | about 667 times higher |
| Leash Orbit Mou default (`PRICE_PER_TOKEN` and `INPUT_PRICE_PER_TOKEN` unset) | not charged | $100 | |

On 2026-12-25 the same list had 490 models, 460 with a paid output price: median $2.20 per million, 453 of them at or above our $0.10 minimum. These are list prices, not demand for this project.

**1,000 base units per token is a demo price, not a market price.** It stays the default so the live demo shows amounts large enough to read. The model in our recorded run is Qwen2.5-1.5B-Instruct, run locally (`web/proof.json`), smaller than all three above. To ask a market-like price, set the same value on both sides, for example `PRICE_PER_TOKEN=2 MAX_PRICE_PER_TOKEN=2` ($0.20 per million output tokens). The unit tests pay a 10-token answer at 3 base units per token between a real Provider and Pepe over a local WebSocket, on a simulated chain, not on testnet (`test/price.test.ts`). On testnet, a run of 2026-12-25 paid 60,017 tokens at 20 base units ($2 per million): open [`cea717e2…`](https://stellar.expert/explorer/testnet/tx/cea717e2513c0cbcc289339b724f2e4028f22ee203940ef2cc4bf540d9e59bca), close [`4366c8f5…`](https://stellar.expert/explorer/testnet/tx/4366c8f5db07cdfa0e9599b99f7fe209f2517c36410a4c8399fccc7c715cb94c). No run at 2 base units is recorded.

Limits of the price today:

- **The smallest price is 1 base unit, $0.10 per million tokens.** USDC has 7 decimals and the price is per token, so Llama 3.1 8B's $0.04 cannot be asked. Pricing per 1,000 tokens would remove this limit; the protocol does not do it.
- **Input tokens are free by default.** The provider can charge for the prompt with `INPUT_PRICE_PER_TOKEN` (paid by a voucher before the model runs, so a client that hangs up first gets nothing read), and refuses any prompt above `MAX_INPUT_TOKENS` (default 4,000, the most an open can carry) before it runs the model. Pepe refuses any input price above `MAX_INPUT_PRICE_PER_TOKEN` (default 0). See [SELL-PER-TOKEN.md](SELL-PER-TOKEN.md#input-tokens). Tested offline (`test/input-tokens.test.ts`) and on testnet (case 17 in [the live runs](evidence/testing/live.md)).

## Caveats

- **Testnet rent changes day to day,** and with every extension. Treat every figure as a sample from the date above, not a constant. Run `pnpm costs` again before you rely on a number.
- **Mainnet is different.** Rent and resource prices are set by network configuration and ledger size. Inclusion fees rise when the network is busy. XLM has a market price. None of the numbers here is a mainnet quote.
- **Who pays.** Pepe's opens, top-ups, `close_start` and refunds are paid by the agent's submitter, a separate G account that is never a signer on the smart account. The provider pays its own close. In x402, the facilitator pays the fee, so the payer pays no XLM. The public x402.org facilitator sponsored `877e15fc…` and `709ead3d…`. A facilitator refuses a payment whose simulated fee is above its ceiling, which is 50,000 stroops by default in `@x402/stellar` (the public one does not publish its own). Both payment rows here are under 20,000.
- **Fees only.** The break-even compares network fees. It leaves out the USDC paid for the answers, which is the same either way. It also leaves out the deposit a channel locks until it closes.
- **The guard renews nothing on direct payments.** On a v6 merchant payment the guard extends no TTL, so an agent that only pays merchants needs someone to call `keep_alive` every few weeks. That call's rent is not in this sheet.
- **`refund` on v6 was not simulated.** The script simulates it only on a channel of Pepe's that is past its `close_start` wait, and there was none in this run. On chain, v6 refunds cost 12,595 to 12,602 stroops ([25 December runs](#v6-fees-25-december-runs) and `9c654dfd…`).
- **Simulations carry real signatures.** The auth entries sent to the RPC are signed for real and could be submitted by whoever sees them, so they expire 2 ledgers after signing. The G-to-G row signs with a dedicated comparison payer, never with the provider's key.
- **Shared testnet.** Other runs open and close Pepe's channels. The script picks the newest open channel it finds, so another run may use a different channel and print slightly different numbers.
