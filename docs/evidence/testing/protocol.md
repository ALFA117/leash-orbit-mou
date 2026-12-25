# Attacks on the payment protocol

What we tried against Pepe and the provider, off-chain, on 2026-12-25. The real `Pepe` and the real `Provider` talk over real WebSockets on this machine. The chain is the fake one the tests use (`test/fake-chain.ts`), so nothing here was sent to testnet and no real key was used. We attacked commit `4c25756`, then fixed what broke on this branch.

A second, separate check repeated every problem, found V1 to V3, and corrected this page where it said more than the tests showed.

Run them with `node --import tsx --test test/protocol-*.test.ts`. The fuzz seed is fixed; `FUZZ_SEED` and `FUZZ_ROUNDS` try others. After the fixes, seeds 1 to 6 with 60 rounds also pass.

**Held** means the attack failed. **Broke, fixed** means it worked at `4c25756` and fails now. We undid these fixes one at a time, 48 changes in all, and a test failed each time.

## What held

| What we tried | What should happen | What happened | Where to check |
|---|---|---|---|
| Thousands of broken messages through both parsers: wrong types, huge numbers, unicode, `__proto__` keys, cut or doubled JSON, deep nesting | A clean message or nothing. No exception, no change to `Object.prototype` | Held | `test/protocol-fuzz.test.ts:61` |
| Random hostile clients on 4 channels: dust, forged, foreign and mainnet vouchers, broken messages, hang-ups, reconnects. They hold the voucher key | Never more than the credit window unpaid. Never a voucher the channel would refuse | The first run got past the window by one batch (P9). Held since that fix | `test/protocol-fuzz.test.ts:96` |
| Random hostile providers: wrong prices, wrong claims, invented old debts, a second `ready`, broken messages, split emoji | Every voucher is for Pepe's own channel, higher than the last, for text Pepe accepted at the price asked, never above the price cap or the per-request cap | Held. The first version of this test did not notice when we removed either cap; this one does | `test/protocol-fuzz.test.ts:165` |
| A voucher key with a small-order part (the payer picks the key) | The provider accepts exactly what the strict ed25519 equation accepts | Held: even and odd cases both match | `test/protocol-fuzz.test.ts:236` |
| 600 broken connections | No socket and no locked channel left. Less than 8 MiB of heap kept after 400 of them | Held. The test catches a leak of 80 KB per connection. It would miss one under about 20 KB | `test/protocol-fuzz.test.ts:259` |
| Vouchers for another channel, for mainnet, by another key, with another amount, with S + L, above the debt, zero, and sent twice | Refused, and the best voucher stays | Held | `test/protocol-hostile.test.ts:21` |
| A voucher for exactly the deposit, and one base unit above it | The first is paid in full, the second is refused | Held | `test/protocol-hostile.test.ts:69` |
| 20 sessions at once on one channel, all with the key | One is served | Held: 32 unpaid tokens in all, 19 refused | `test/protocol-hostile.test.ts:96` |
| Two Pepes with one data directory, asking at once | One is served, and the book is right | Held | `test/protocol-hostile.test.ts:109` |
| A provider that serves both Pepes on one channel | It is paid for one of the two answers, because vouchers are cumulative | Held. The cheating provider loses | `test/protocol-hostile.test.ts:125` |
| Cash the same voucher twice, or a higher amount than signed | The second pays nothing, the other fails | Held (against our model of the contract, not the contract) | `test/protocol-hostile.test.ts:142` |
| Repeated, reordered and missing provider messages | Paid once for the text, or refused | Held before `done`. After `done`, see P3 | `test/protocol-hostile.test.ts:156` |
| A small compressed message that unpacks to 40 MB | Refused by its real size | Held | `test/protocol-hostile.test.ts:185` |
| Slow clients: a silent socket, half a frame, a fragment with no end | Cut off, while an honest Pepe is served | Held | `test/protocol-hostile.test.ts:204` |
| SIGKILL Pepe at 4 steps of a voucher | The book is never below what was sent. The next run is served, and pays the token that was not signed | Held for what was signed. The unsigned token stayed a debt until P4 was fixed | `test/protocol-chaos.test.ts:36` |
| SIGKILL the provider in the middle of an answer | The last voucher it reported is on disk. The next run settles the rest | Held | `test/protocol-chaos.test.ts:86` |
| Pepe dies before or after `open`, `top_up`, `close_start` and `refund` land | The next Pepe finds every deposit and gets it back | Held in all 8 cases | `test/protocol-chaos.test.ts:123` |
| Disk full at each of Pepe's 7 writes; a read-only data directory | Nothing unsaved is sent. The next run works, with one deposit | Held | `test/protocol-chaos.test.ts:164`, `test/protocol-chaos.test.ts:206` |
| Channel book cut in half, emptied, or filled with zeros | Pepe stops before it spends, and does not overwrite the file | Held. A person has to repair the file | `test/protocol-chaos.test.ts:230` |
| The provider's voucher file damaged the same way | It does not start with no vouchers | Held. It does not start at all until someone repairs the file, so nothing is cashed meanwhile | `test/protocol-chaos.test.ts:248` |
| The RPC fails before an answer or in the middle of one, or shows an old deposit | No credit on a failed read, none past the deposit it shows | Held | `test/protocol-chaos.test.ts:261` |
| The answer to an `open` is lost and the RPC is down | The open blocks a second deposit until the RPC is back | Held | `test/protocol-chaos.test.ts:296` |
| The clock jumps a day forward and back between vouchers | The payment does not change | Held. A weak test: from reading the code, nothing in that path uses the clock | `test/protocol-chaos.test.ts:315` |

## What broke

| What we tried | What should happen | What happened | Where to check |
|---|---|---|---|
| **P1.** A stranger with no key opens Pepe's channel. Its address is public on-chain | Refused: only the holder of the voucher key may use a channel | **Broke, fixed.** The stranger got 32 free tokens, and Pepe was locked out until it reclaimed the channel. A saved voucher worked as well as nothing, so a signed voucher is not enough proof. Now the provider sends a random challenge, and gives no token and does not hold the channel until the voucher key has signed it | `test/protocol-fixes.test.ts:38`, `test/protocol-fixes.test.ts:72`, `test/protocol-fixes.test.ts:128` |
| **P2.** An open that landed, while the RPC answers 404 (a node behind, or a clock ahead), or answers `balance 0` once by mistake | The deposit stays in Pepe's book until it is certain that it never landed | **Broke, fixed.** The record became `closed` for good, Pepe opened a second deposit, and `reclaim` never looked at the first. Now an unclear answer leaves it pending, only the chain's own clock ends the wait, and a channel that turns up later is open again. `reclaim` also looks at old records closed this way | `test/protocol-fixes.test.ts:156`, `test/protocol-fixes.test.ts:178`, `test/protocol-fixes.test.ts:222` |
| **P3.** A provider sends text after `done` | Ignored | **Broke, fixed.** Pepe reported 1,000 base units paid but signed 100,000, and the next request handed that over. The per-request cap still limited it. Now nothing counts after `done` | `test/protocol-fixes.test.ts:237` |
| **P4.** Pepe is killed or loses its network in the middle of answers | The next run settles the debt and is served | **Broke, fixed.** Nothing settled it, and at 32 tokens the channel was refused on every run. One kill left between 1 and 32 tokens. Now `ready` says what is unpaid, and the first voucher pays it. Pepe cannot check that claim after a crash, so it accepts at most 32 tokens of it in the life of a channel, then leaves the channel | `test/protocol-fixes.test.ts:258`, `test/protocol-fixes.test.ts:278` |
| **P5.** The provider's disk refuses one write | The answer ends with an error | **Broke, fixed.** The whole process exited, watcher included. Now that answer ends, the voucher stays in memory and is saved later, and nothing new is served until a write works | `test/protocol-fixes.test.ts:295` |
| **P6.** One payer with 20 used channels closes them all together | The provider cashes all of them in the refund wait | **Broke, reduced but still open.** One fee account cashes one channel per ledger. In our simulation (one ledger every 250 ms) about half of the 20 were cashed in a wait of 12 ledgers and 2 to 4 in a wait of 6, before and after the change. What changed: channels are read side by side, the largest amounts go first, every channel is read again before each transaction (a review found that a big close started during the queue was seen too late), and the provider keeps trying after the wait (V2). A provider with many channels should cash often | `test/protocol-fixes.test.ts:336` |
| **P7, V1.** An RPC that accepts a request and never answers | Both sides give up and ask again | **Broke, fixed.** The watcher sent 1 request in 75 s, and Pepe waited for good, with every later request behind it. Now a request ends after 10 s. In a run by hand the watcher sent 4 requests in 35 s, and Pepe's first call failed after 10.1 s | `test/protocol-fixes.test.ts:347` (the limit is set), `test/soroban.test.ts:111` (it works) |
| **P8.** Two provider processes with one key and one data directory | Both keep their vouchers | **Broke, fixed.** Each save erased the other's. Now a save changes only its own channels and keeps the higher voucher | `test/protocol-fixes.test.ts:354` |
| **P9.** An unpaid debt, then a new connection, with a model that sends big batches | At most 32 unpaid tokens on a channel | **Broke, fixed.** It reached 62 with batches of 31. Old debt now counts from the first batch. The exception in docs/SELL-PER-TOKEN.md stays: one batch bigger than the whole window is sent once everything is paid | `test/protocol-fixes.test.ts:375` |
| **P10.** The provider settled on-chain, lost its voucher file, and the payer hides its last voucher | The provider starts from what is already withdrawn | **Broke, fixed.** 200 more tokens were served for vouchers that pay 0. Now it serves only the 50 the channel can still pay | `test/protocol-fixes.test.ts:394` |
| **P11.** Pepe signs past the deposit because a hostile provider sent more | It stops at the deposit | **Broke, fixed.** With a deposit of 10,000 it signed 60,000, then topped up on 3 runs in a row with no answer. Now it stops at the deposit, and does not top up a channel that is signed away | `test/protocol-fixes.test.ts:417` |
| **P12.** An empty `tokens` message now and then, or a letter at a time | Pepe gives up at some point | **Broke, fixed.** Empty messages kept it waiting without end. Now only something new counts, and one answer lasts 10 minutes at most, or 1 s per token asked if that is longer | `test/protocol-fixes.test.ts:440` |
| **P13.** Vouchers of 1 base unit, one before each 5 s limit | The answer ends | **Broke, fixed.** Still open after 27 s for 6 base units. Now one 5 s limit covers the whole payment a batch waits for | `test/protocol-fixes.test.ts:462` |
| **P14.** The disk fills between creating a lock file and writing its text | The lock goes away | **Broke, fixed.** The empty lock blocked two writes for 10 s each. Now it is removed, and an empty one left by a dead process is taken over after 1 s | `test/protocol-fixes.test.ts:481` |
| **P15.** Two Pepes start together, one with a slow RPC | One deposit, one top-up | **Broke, fixed for a slow RPC, open for a tie.** Two deposits and two top-ups before; one of each now. If both ask for a top-up in the same moment, both still land. The money is in Pepe's own channel, inside the daily budget, and `reclaim` returns it | `test/protocol-fixes.test.ts:501` |
| **P16.** Make the provider fail while a stranger listens | It says that it failed | **Broke, fixed.** It sent the error's own text, with local paths. Now that text goes to the operator's log only | `test/protocol-fixes.test.ts:532` |
| **P17.** Terminal codes in the provider's text, model name or reasons; `done` with no price | `pnpm agent` prints plain text. No false success | **Broke, fixed.** The codes could clear the screen and print a false payment line. They are removed, and `done` before `ready` is an error | `test/protocol-fixes.test.ts:546`, `test/protocol-hostile.test.ts:156` |
| **P18.** Seven small ones: a refused socket that starts a model; a full window not on disk; a watcher blinded by one wrong `balance 0`; a hang-up during the model lookup; a record from a clock a year ahead; a channel book from a newer version; questions with no pause | No free tokens, no lost voucher, no lost deposit | **Broke, fixed,** all seven. A book Pepe cannot read is now refused and left as it is, never overwritten | `test/protocol-fixes.test.ts:563`, `test/protocol-fixes.test.ts:599`, `test/protocol-fixes.test.ts:612`, `test/protocol-fixes.test.ts:630`, `test/protocol-fixes.test.ts:652` |
| **V2.** The refund wait ends and Pepe has not taken the money back yet | The provider still cashes: the contract pays until the refund | **Broke, fixed.** The watcher stopped at the end of the wait | `test/protocol-fixes.test.ts:342`, `test/guards.test.ts` (`shouldCash`) |
| **V3.** A client that vanishes after `done` without closing its socket | The channel is free soon | **Broke, fixed.** It stayed locked for about 35 s. Now it is cut off 1 s after the provider hangs up, which is 5 s after `done` | `test/protocol-fixes.test.ts:661` |
| `GET //` on the provider's local HTTP routes | 400 | **Broke, fixed.** The error ended the process. Only a program on the same machine could send it | `test/provider-server.test.ts` (last test) |

## Limits that remain

- **An agent that stops paying keeps up to 32 unpaid tokens per channel** (0.0032 USDC at the list price), as before. Taking them now needs the channel's voucher key.
- **A dishonest approved provider can invent up to 32 tokens of old debt per channel.** After that Pepe leaves the channel and opens another one, inside the daily budget, at most once a day for each provider. `pnpm reclaim` gets the old deposit back, less what Pepe signed.
- **An approved provider can also force new channels** by closing each one on-chain after one token: each new channel uses one more deposit of the daily budget. The owner can cap one provider's share of it, or remove the provider.
- **Plain `ws://` hides nothing.** Someone who can change the traffic between Pepe and the provider can still take over a connection after the proof. Use TLS in front of a provider that others reach.
- **Many closes at once** can still outrun one fee account (P6).
- **Two provider processes with one key** share what they were paid before each answer, not during one. Two answers at the same moment on one channel, one from each process, can be paid as one. Run one process per key.
- **Two top-ups in the same moment** from two Pepe processes both land (P15).

## What a review of the merged fixes found

A second reviewer attacked the fixes above and found seven more problems in the client, all reproduced and fixed, each with a test: the late look at big closes (P6), a lying provider that used up the whole day's budget in deposits (R2), old debt that the gateway did not show, a gateway that ran into the provider's own connection limit, a nearly empty channel that refused small requests for ever (R5), one wrong `balance 0` that blocked a healthy channel (R6), and a second provider process that delivered the same tokens twice for one payment (R7). The R tests are at the end of `test/protocol-fixes.test.ts`; the two about the gateway are in `test/gateway-robust.test.ts`.

## Not tested here

- The real contracts and testnet. The contract's side is a model of `close` and `settle` in `test/protocol-harness.ts`. That a late close still pays (V2) comes from reading the contract's own tests, `test_close_after_close_start_effective` in `contracts/channel/src/test.rs`.
- The fixes together with a live deployment: a provider with this version needs a Pepe that has it too, because the provider now asks for the proof.
- A real full disk, and a power cut. The files are not flushed with `fsync`, but we did not test what a power cut leaves.
- Floods from many addresses. This machine has one.
