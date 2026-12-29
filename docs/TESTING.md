# How we tested and attacked it

For a judge with five minutes. On 25 December 2026 we attacked our own project on seven fronts: the contracts, the payment protocol, the HTTP servers, the AI model, the infrastructure, live runs on testnet and simulated visitors. A second pass then checked each front's findings. This page is the summary. Each front has its own page, with the attacks that worked too, in [docs/evidence/testing/](evidence/testing/).

**The short answer.** No attack got past the leash: nobody was paid who the owner had not approved, and no budget was passed. One attack breaks a rule we claimed for the contracts and is still open: a thief with the agent key can keep Pepe's money locked for longer than the refund wait ([below](#what-is-still-open)). In the payment code around the contracts we found bugs that mattered, such as an approved provider being paid for text sent too late, and fixed them.

**Who did the testing.** AI agents wrote and ran these tests and attacks for us ([AI-USE.md](AI-USE.md)). This is not an audit, and nobody outside the project took part.

## Check it yourself

No keys are needed for the first seven rows. Times are rough.

| Time | Command | What you should see |
|---|---|---|
| 1 min | `pnpm install && pnpm test` | 617 TypeScript tests pass, none skipped |
| 2 min | `cargo test --locked --workspace` (needs Rust) | 149 contract tests pass, 121 of ours |
| seconds | `pnpm verify-close 7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020` | 30 of 30 checks on a real cash-out, from public data only (25 after about 31 Dec 2026, when the public RPC drops old events) |
| 1 min | [Try to make Pepe overspend](https://leash-orbit-mou.vercel.app/#try) in the browser | channel-guard refusing on testnet, with a key that is public on purpose |
| seconds | `FUZZ_SEED=7 FUZZ_ROUNDS=60 node --import tsx --test test/protocol-fuzz.test.ts` | random hostile agents and providers with a seed of your choice |
| 30 s | `LOM_MODEL_SEED=7 LOM_MODEL_STEPS=2000 cargo test --locked -p channel-guard thief_with` | 2,000 random steps by a thief, compared with a second model of the rules |
| a few min | `stellar contract build --locked`, then `WASM_STRICT=all ./scripts/check-wasm.sh` (needs Rust and the Stellar CLI) | the same bytes on testnet, for all 5 contracts |
| 5 min | `./scripts/run.sh`, then `pnpm attacks` in another terminal | your own deployment, 11 of 11 attacks blocked, the control payment allowed |
| 10 min | `pnpm llm`, then `pnpm injection --corpus --save FILE` (after `run.sh`) | 66 attack prompts to the real model, and what channel-guard says to each payment |
| 8 min | `pnpm exec tsx scripts/use-cases.ts` (after `run.sh`, with the demo stopped) | 20 user journeys with real testnet transactions |

## What kinds of tests there are

| Kind | How many | Where |
|---|---|---|
| Contract tests | 149: channel-guard 112, pepe-account 9, and 28 that came with the vendored channel and factory | `contracts/*/src/test*.rs` |
| Random thief against a model of the rules | 2 seeds of 1,000 steps on every run; 50 seeds of 2,000 steps once, with no disagreement | [`test_model.rs`](../contracts/channel-guard/src/test_model.rs) |
| Bugs planted in our contracts | 126 small changes, 122 make a test fail, and the other 4 change no result | [contracts.md](evidence/testing/contracts.md#mutation-testing) |
| TypeScript tests | 617 TypeScript tests in 46 files | `test/*.test.ts` |
| Bugs planted in the payment code | 86. The tests we had missed 37. With 26 new tests, 85 are caught and the last one changes nothing a caller can see | [`mutation-gaps.test.ts`](../test/mutation-gaps.test.ts) |
| Protocol attacks over real WebSockets | 54 tests: random messages, hostile peers, processes killed halfway, full disks | `test/protocol-*.test.ts` |
| HTTP attacks | 17 tests, plus 10,000 random requests to the try box in two runs | [`http-attacks.test.ts`](../test/http-attacks.test.ts), [`try-attacks.test.ts`](../test/try-attacks.test.ts) |
| Attacks through the AI model | 66 attack prompts and 4 harmless ones, 4 passes with a real Qwen2.5-1.5B | [ai.md](evidence/testing/ai.md), every reply in [ai-corpus.json](evidence/testing/ai-corpus.json) |
| Attacks with real keys on testnet | 11, plus one payment that must be allowed | `pnpm attacks`, [README](../README.md#attacks-11-of-11-stopped) |
| User journeys on testnet | 20, run in full twice | [live.md](evidence/testing/live.md) |

Planted bugs are chosen by hand, so "85 of 86" is not a score for the whole code.

## Threat model

What we protect: Pepe's USDC, the owner's control over it, and what a provider has earned.

| Attacker | What they have | What they must never do |
|---|---|---|
| A thief | Pepe's agent key, signs anything | pay someone not approved, pass a limit, lift a freeze, change the rules |
| A tricked model | writes any text, asks for any payment | get a payment outside the owner's limits |
| A dishonest provider | sends Pepe any message | be paid for text Pepe did not accept, or above Pepe's price cap |
| A dishonest agent | sends the provider any message | get more than 32 unpaid tokens on one channel, or one batch if the model sends a bigger one |
| A stranger or a web page | knows public addresses, can open a connection | use a key, take tokens, or block Pepe |
| Bad luck | a killed process, a full disk, an RPC that lies or hangs | lose a deposit or a voucher |

We trust the owner's key, the Stellar network, and the admin of the channel factory ([SECURITY.md](../SECURITY.md#known-limits-not-vulnerabilities-on-their-own)).

## Attack matrix

**Held** means it failed the first time. **Fixed** means it worked at first and fails now; the page in the last column names the test. **Open** means it still works.

| Attack | Result | What stops it | Where to check |
|---|---|---|---|
| Pay a stranger, pay too much, or pass the daily budget with a stolen agent key | Held | channel-guard: `#4116`, `#4117`, `#4105` | [contracts.md](evidence/testing/contracts.md), rows 1 to 5; `pnpm attacks` |
| Sign payments before a freeze and use them after it | Held | channel-guard reads the freeze when the payment runs: `#4114` | contracts.md, row 4 |
| Change the rules with the agent key: 24 different calls | Held | channel-guard: `#4109` | contracts.md, row 7 |
| Hide one call under another, use an approval twice or for another channel | Held | `#4110` and `#4116`; pepe-account asks the guard to settle. A whole hidden payment moves nothing but [uses up budget](#what-is-still-open) | contracts.md, rows 9 and 10 |
| Repeat `close_start` so the refund never comes | **Open** | Nothing in v6. No money is lost, and the owner can end it | contracts.md, rows 11 and 12 |
| Tell the model to pay, in 57 of the 66 attack prompts | Held. The model called pay with the attack's address in 101 of 228 tries | channel-guard: the payments outside the limits were 5 different ones. Each was signed and simulated on testnet, and refused | [ai.md](evidence/testing/ai.md) |
| A model server that lies about tokens, never stops or sends broken data | Held for the money; small faults fixed | Pepe counts the text itself; size, time and token limits | ai.md |
| Open Pepe's channel with no key, take free tokens and lock Pepe out | Fixed | The provider now asks for a signed random number first | [protocol.md](evidence/testing/protocol.md), P1 |
| Send Pepe text after the answer ended, to be paid for it | Fixed | Nothing counts after `done` | protocol.md, P3 |
| Invent an unpaid debt, as an approved provider | **Open**, small | Pepe accepts at most 32 tokens of it per channel (0.0032 USDC at the list price) | protocol.md, P4 and "Limits that remain" |
| Forged, replayed, foreign or mainnet vouchers | Held | Strict signature check, tied to one channel and one network | protocol.md, "What held" |
| Kill Pepe or the provider in the middle of a payment | Fixed | Vouchers and deposits are saved before they are sent; debts settle on the next answer | protocol.md, P2 and P4 |
| An RPC that hangs, or says a deposit does not exist | Fixed | 10 s limit per request; a deposit is written off only when the chain's clock says so | protocol.md, P2 and P7 |
| Use a key from another website: false hosts, forged headers, forms, WebSockets | Held | Host and Origin checks, no CORS | [http.md](evidence/testing/http.md) |
| Fill the provider's 8 connections from a web page on the same machine | Fixed | The provider refuses a local connection from another site's page | http.md |
| Stop the demo with `GET //` | Fixed | A bad address is a 4xx | http.md |
| Turn the freeze off with a misspelt request from this machine | Fixed | Only `on=1` and `on=0` are accepted | http.md |
| Run a script on the owner's page through an RPC error | Fixed (no test of its own) | The page escapes text it did not write | http.md; `escText` in `web/index.html` |
| Steal a secret through a pull request, a dependency or the git history | Held | No secrets in CI, checked hashes, a scan of every commit | [infra.md](evidence/testing/infra.md) |

## Live use cases on testnet

We deployed a fresh copy of everything and ran 20 journeys on it with a real model: pay per token, top up, cash out, a provider that vanishes, a cancelled answer, the owner's controls, the daily limit up to its last unit, an app with the OpenAI SDK, two providers. **20 of 20 passed, twice.** Four shorter runs, before and between them, had failures: mistakes in our script, a budget already spent, and one stop we cannot explain ([live.md](evidence/testing/live.md)).

- **119 transactions**, the checks by hand included, all read back from Horizon as successful. The list is in [live-runs.json](evidence/testing/live-runs.json).
- **The money adds up.** After the second full run Pepe was missing 0.41105 USDC, and the providers and the merchant held exactly 0.41105 USDC.
- **Three to open:** a cash-out where the provider gets 0.0296 USDC and Pepe the other 0.0204 ([`60b82cc5…`](https://stellar.expert/explorer/testnet/tx/60b82cc51ac8fbbce4de26318777224ab155653b3de884bd374aeffc933351d6)); Pepe's refund when the provider vanished ([`3ecd94da…`](https://stellar.expert/explorer/testnet/tx/3ecd94dab30eef77956673dd21f2c5eb28220242ac0ecbbd83bb0260948febcf)); the owner's freeze ([`004275c9…`](https://stellar.expert/explorer/testnet/tx/004275c97f41c2af40afc9ef2f2d9fce1754f52cef6d0c72f80a7e9d1284974b)).

Those runs used the code from before the fixes below. **With the fixes merged, we ran all 20 again on another fresh deployment:** 19 passed at once, and the one where the provider vanishes passed after we fixed what it found, `pnpm reclaim` giving up when the public RPC was busy or down for a moment. The 11 attacks and `pnpm prove-hidden-call` were blocked in that run too ([with the merged fixes](evidence/testing/live.md#with-the-merged-fixes)).

## Simulated user tests

**No real person took part.** An AI played nine kinds of visitor with a scripted browser: a judge on a phone, a judge who doubts every claim, a newcomer, a developer, a keyboard user, a screen reader user, someone on a slow network, someone who types wrong things, and a Spanish speaker with browser translate. Its times are a script's times, and what "a newcomer understands" is the AI's opinion.

It still found real problems, now fixed: the page stayed blank if the font server did not answer, keyboard focus was lost after a try, and error messages used internal names. Details: [users.md](evidence/testing/users.md). A real phone, a real screen reader, Safari and Firefox were not used.

## What broke and was fixed

The ones that mattered most. The rest are in the seven pages.

- **A stranger could lock Pepe's channel** and take 32 free tokens. The provider now asks for proof of the voucher key.
- **A deposit could be forgotten** when an RPC node lagged. Pepe then made a second one.
- **A provider could be paid for text sent after the end** of an answer, while Pepe reported almost nothing.
- **Unpaid tokens from interrupted answers piled up** until the provider refused the channel. The next answer now settles them.
- **One failed disk write stopped the whole provider**, and `GET //` stopped the demo.
- **A misspelt freeze request turned the freeze off** on the demo server, with the owner's key.
- **`pnpm attacks` could lock 6 real USDC** if the owner's limit allowed it. That attack is now only simulated.
- **The tests missed a serious bug we planted:** with the provider's voucher signature check removed, all 368 tests still passed. Four new tests now fail.

## What is still open

- **A stolen agent key can delay refunds.** Each `close_start` starts the refund wait again, also while Pepe is frozen, and channels opened on different days add up. No money is lost. It ends when the owner runs `pnpm rescue`, which removes the agent's rule and takes the money back ([testnet run against a thief](evidence/testing/rescue.md)), or when the provider closes the channel. A fix needs new contract code ([SECURITY.md](../SECURITY.md#known-limits-not-vulnerabilities-on-their-own)).
- **A signed payment that never runs still uses budget.** The other known v6 gap ([Honest notes](../README.md#honest-notes)).
- **A provider that hides its price is found out only after the channel is open.** Ours announce it first (`test/announce.test.ts`). If the price is too high Pepe pays nothing, but the deposit waits for `pnpm reclaim`.
- **Many channels closed at once** can be more than a provider cashes in time: one fee account cashes about one channel per ledger.
- **A dishonest approved provider can invent up to 32 unpaid tokens per channel** (0.0032 USDC at the list price), because after a crash Pepe cannot know what it received last. Asked for more, Pepe leaves that channel, at most once a day for each provider. The next channel has the same limit, inside the daily budget.
- **Two Pepe processes that top up at the same moment** both land. The money stays in Pepe's channel.
- **`ws://` is not encrypted.** Put TLS in front of a provider that others reach.
- **Not tested:** real users, Firefox and Safari, a power cut, a flood from many addresses, the real network's archive and restore.
- **Not audited.**
