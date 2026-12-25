# Attacks on the payment protocol

What we tried against Pepe and the provider, off-chain, on 2026-12-25. The real `Pepe` and the real `Provider` talk over real WebSockets on this machine. The chain is the fake one the tests use (`test/fake-chain.ts`), so nothing here was sent to testnet and no real key was used. The code attacked is commit `4c25756`.

The three test files run in about 10 seconds: `node --import tsx --test test/protocol-*.test.ts`. The fuzz seed is fixed; `FUZZ_SEED` and `FUZZ_ROUNDS` try others. We also ran seeds 1 to 6 with 60 rounds, and all passed.

Rows marked **Broke** are problems we found. This page records them as they were at that commit, before any fix. Their scripts were run by hand and are not in the repository, because a test that fails cannot be committed; the row says how to repeat each one.

## What held

| What we tried | What should happen | What happened | Where to check |
|---|---|---|---|
| Thousands of broken messages through both parsers: wrong types, huge numbers, unicode, `__proto__` keys, cut or doubled JSON, deep nesting | A clean message or nothing. No exception, no change to `Object.prototype` | Held | `test/protocol-fuzz.test.ts:58` |
| Random hostile clients on 4 channels: dust, forged, foreign and mainnet vouchers, broken messages, hang-ups, reconnects | Never more than the credit window unpaid. Never a voucher the channel would refuse | Held, with one correction: the most we saw was the window plus one batch (see P9) | `test/protocol-fuzz.test.ts:93` |
| Random hostile providers: wrong prices, wrong claims, a second `ready`, broken messages, split emoji | Every voucher is for Pepe's own channel, higher than the last, for text really sent, under the price cap and the per-request cap | Held | `test/protocol-fuzz.test.ts:163` |
| A voucher key with a small-order part (the payer picks the key) | The provider accepts exactly what the strict ed25519 equation accepts | Held: even and odd cases both match | `test/protocol-fuzz.test.ts:216` |
| 600 broken connections | No socket, no locked channel, no growing memory | Held | `test/protocol-fuzz.test.ts:239` |
| Vouchers for another channel, for mainnet, by another key, with another amount, with S + L, above the debt, zero, and sent twice | Refused, and the best voucher stays | Held | `test/protocol-hostile.test.ts:21` |
| A voucher for exactly the deposit, and one base unit above it | The first is paid in full, the second is refused | Held | `test/protocol-hostile.test.ts:69` |
| 20 sessions at once on one channel | One is served | Held: 32 unpaid tokens in all, 19 refused | `test/protocol-hostile.test.ts:96` |
| Two Pepes with one data directory, asking at once | One is served, and the book is right | Held | `test/protocol-hostile.test.ts:109` |
| A provider that serves both Pepes on one channel | It is paid for one of the two answers, because vouchers are cumulative | Held. The cheating provider loses | `test/protocol-hostile.test.ts:125` |
| Cash the same voucher twice, or a higher amount than signed | The second pays nothing, the other fails | Held (against our model of the contract, not the contract) | `test/protocol-hostile.test.ts:142` |
| Repeated, reordered and missing provider messages | Paid once for the text, or refused | Held before `done`. After `done`, see P3 | `test/protocol-hostile.test.ts:156` |
| A small compressed message that unpacks to 40 MB | Refused by its real size | Held | `test/protocol-hostile.test.ts:182` |
| Slow clients: a silent socket, half a frame, a fragment with no end | Cut off, while an honest Pepe is served | Held | `test/protocol-hostile.test.ts:200` |
| SIGKILL Pepe at 4 steps of a voucher | The book is never below what was sent. The next run is served | Held when tokens are paid one by one. With a fast model, see P4 | `test/protocol-chaos.test.ts:30` |
| SIGKILL the provider in the middle of an answer | The last voucher it reported is on disk. The next run settles the rest | Held | `test/protocol-chaos.test.ts:74` |
| Pepe dies before or after `open`, `top_up`, `close_start` and `refund` land | The next Pepe finds every deposit and gets it back | Held in all 8 cases | `test/protocol-chaos.test.ts:111` |
| Disk full at each of Pepe's 7 writes; a read-only data directory | Nothing unsaved is sent. The next run works, with one deposit | Held | `test/protocol-chaos.test.ts:152`, `:194` |
| Channel book cut in half, emptied, or filled with zeros | Pepe stops before it spends, and does not overwrite the file | Held. A person has to repair the file | `test/protocol-chaos.test.ts:218` |
| The provider's voucher file damaged the same way | It does not start with no vouchers | Held. It does not start at all until someone repairs the file, so nothing is cashed meanwhile | `test/protocol-chaos.test.ts:236` |
| The RPC fails, or shows an old deposit | No credit on a failed read, none past the deposit it shows | Held | `test/protocol-chaos.test.ts:249` |
| The answer to an `open` is lost and the RPC is down | The open blocks a second deposit until the RPC is back | Held | `test/protocol-chaos.test.ts:278` |
| The clock jumps a day forward and back during an answer | The payment does not change | Held | `test/protocol-chaos.test.ts:297` |

## What broke

| What we tried | What should happen | What happened | Where to check |
|---|---|---|---|
| **P1.** A stranger with no key opens Pepe's channel. Its address is public on-chain | Refused: only the holder of the voucher key may use a channel | **Broke.** The stranger got 32 free tokens. Pepe was refused while it was connected (`channel already in use`) and after it left (`32 tokens are still unpaid on this channel`), also after a provider restart. Pepe's deposit is safe, but it has to reclaim it and open another channel | `Provider.handle` and `serve` in `src/provider/provider.ts`. Send an `open` with Pepe's channel and no `resume`, then let Pepe ask |
| **P2.** An open that landed, while the RPC answers 404 (a node behind, or a clock ahead) | The deposit stays in Pepe's book until it is certain that it never landed | **Broke.** The record became `closed`, which is final. Pepe opened a second deposit, and `reclaim` never looked at the first one: 0.5 USDC left in the channel | `reconcile` and `ensureNow` in `src/agent/pepe.ts`. Make the open throw a `SorobanError` with `expired` false, and `getContractData` answer 404 once |
| **P3.** A provider sends text after `done` | Ignored | **Broke.** Pepe reported 1 token and 1,000 base units paid, but signed 100,000. The next request handed that voucher over. The per-request cap still limits it: twice the maximum tokens | `finish` in `src/agent/pepe.ts` does not stop the message handler |
| **P4.** Pepe is killed or loses its network in the middle of answers | The next run settles the debt and is served | **Broke.** Nothing settles that debt. In 6 kills it was 3 to 29 tokens each time. At 32 the channel is refused on every run until `pnpm reclaim`. In one test run on a busy machine, one kill was enough | `ask` in `src/agent/pepe.ts` and the `carried` debt in `src/provider/provider.ts` |
| **P5.** The provider's disk refuses one write | The answer ends with an error | **Broke.** The whole provider process exited with code 1, watcher included | `Provider.save` inside the `message` handler. Run it with its data directory at mode 500 and send one good voucher |
| **P6.** One payer with 20 used channels closes them all together | The provider cashes all of them in the refund wait | **Broke.** It cashes one per ledger. With a wait of 12 ledgers it cashed 10 of 20, with a wait of 6 it cashed 2 of 20. The payer can take the rest back | `Provider.check`. Simulated with one ledger every 250 ms |
| **P7.** An RPC that accepts a request and never answers | The watcher gives up and asks again | **Broke.** One request in 75 seconds, with a pass due every second. A refund wait is about 60 seconds | `Provider.watch`; `src/provider/server.ts` sets no `rpcTimeoutMs` |
| **P8.** Two provider processes with one key and one data directory | Both keep their vouchers | **Broke.** Each save wrote only the channels that process knew, so the other one's voucher left the disk. After a restart it was gone until Pepe came back | `Provider.save` uses `writeJson`, not `updateJson` |
| **P9.** An unpaid debt, then a new connection, with a model that sends big batches | At most 32 unpaid tokens on a channel | **Broke, by one batch.** 62 tokens with batches of 31, 40 with batches of 20, 33 with batches of 3 | The wait loop in `Provider.serve` skips the check when `owed` equals `paid`, and forgets `carried` |
| **P10.** The provider settled on-chain, lost its voucher file, and the payer hides its last voucher | The provider starts from what is already withdrawn | **Broke.** 200 more tokens were served for vouchers that pay 0 | `serve` ignores `state.withdrawn` |
| **P11.** Pepe signs past the deposit because a hostile provider sent more | It stops at the deposit | **Broke.** With a deposit of 10,000 it signed 60,000. After that, 3 runs in a row each added a deposit and got no answer | `ask` does not know the deposit |
| **P12.** An empty `tokens` message now and then | Pepe gives up at some point | **Broke.** With a silence limit of 200 ms it was still waiting after 6 s. It pays nothing, but it hangs | `awake` in `ask` |
| **P13.** Vouchers of 1 base unit, one before each 5 s limit | The answer ends | **Broke.** Still open after 28 s, for 6 base units. By arithmetic, one window lasts about 40 hours for 0.0032 USDC, and holds the model's slot | `waitForPayment` in `src/provider/provider.ts` |
| **P14.** The disk fills between creating a lock file and writing its text | The lock goes away | **Broke.** The empty lock stayed. The next two writes each blocked the process for 10 s and failed; the third worked | `acquire` in `src/lib/json-file.ts` |

Smaller ones: a socket that is already refused can still start the model with a second message; the provider sends local file paths to the client in `internal error: ...`; `pnpm agent` prints the provider's text with its terminal codes; two Pepes that start together with one slow RPC can open two channels, and `reclaim` gets both back.

## Not tested here

- The real contracts and testnet. The contract's side is a model of `close` and `settle` in `test/protocol-harness.ts`.
- A real full disk, and a power cut. The files are not flushed with `fsync`, but we did not test what a power cut leaves.
- Floods from many addresses. This machine has one.
