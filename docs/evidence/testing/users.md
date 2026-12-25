# User testing with simulated people

Run on 2026-12-25 (UTC), on commit `4c25756`.

**These are not real people.** An AI (Claude) played nine kinds of visitor with a script-driven headless Chromium (Playwright). Times are the script's times, so a person will be slower. Judgements about what a newcomer understands are the AI's opinion. No real person has done this test yet.

**Where it ran.** One visit to the hosted site (https://leash-orbit-mou.vercel.app) on a phone screen. Every repeated run used a local build of the same page (`node scripts/build-site.mjs`, same size as the hosted page) on 127.0.0.1. On the local build, a stand-in chain with the same rules answered the try box, Horizon was stubbed, and "Send it for real" got a canned answer. About 22 requests went to the hosted site, Horizon and the testnet RPC. No transaction was sent.

"Problem" marks something to fix. This page records the attack stage, before any fix. Line numbers are those of `web/index.html` at that commit.

| What we tried | What should happen | What happened | Where to check |
|---|---|---|---|
| **Judge, 380 px phone, 3 minutes.** Hosted site: open, tap "Try to break it, live", run the five one-tap cases | Useful text at once, five verdicts inside 3 minutes | Held. First paint 0.5 s. Six taps, 11.8 s in the script. Verdicts: #4104, #4105, #4115, allowed, #4117. No page errors | hosted site, `#try` |
| Same phone: go on to a second case | The next case is close to the verdict | **Problem.** The page moves to the verdict, about 1,760 px below the first case at 380 px and 1,970 px at 320 px. That is more than two screens of scrolling back each time | local build, page positions before and after a tap |
| "Add a provider by itself" on the hosted function | Refused by the Soroban host | Held: `Soroban host: contract re-entry refused`, 253 ms | `GET /api/try?action=rewrite&to=random&usdc=0.1&wait=12&key=pinned` |
| **Judge who distrusts every claim.** Five transactions and one publish named on the landing or in the README | They exist and succeeded, with the fees we print | Held for all six. `c42a14e8` (353,023) plus `7c27ec1b` (22,446) is 375,469 stroops, the number on the page | Horizon: `6b9b2fc8`, `87f84b9d`, `709ead3d`, `9afbbf6f`, `7c27ec1b`, `c42a14e8` |
| The address-prediction claim | The command on the page gives the same address three times | Held: "all three match" | `pnpm predict-channel 6b9b2fc8e599e1382065503adc804ebca57f307a797cb7518eebc33f7c2ccac6` |
| Shortened hashes and copyable IDs | Each opens and copies what it shows | Held on the landing and in five docs | `test/landing-users.test.ts` |
| Fee cards and the headline numbers | They follow from the recorded run and the printed XLM price | Held | `test/landing-users.test.ts` |
| Six links outside stellar.expert (this repo, OpenZeppelin, Perch, Coinbase) | They open | Held: six times HTTP 200. The other links were not opened | `curl -L` |
| The "Reproduce" command under the attacks | It runs the attacks | **Problem.** `./scripts/run.sh && pnpm attacks` never gets to `pnpm attacks`: `run.sh` ends with `exec pnpm demo`, which keeps running. The README says it right: use another terminal | line 614; `scripts/run.sh`, last line |
| The heading "Why nobody had done this" | A claim as careful as the text under it | **Problem.** The text says "As far as we know, no other policy guards payment channels that do not exist yet". The heading leaves the doubt out | line 477 |
| **Person with no crypto knowledge.** Read the first 115 words (about 30 seconds) | They can say what it does and why it is hard | Partly (AI judgement). What it does is clear. Why it is hard uses "payment channel" and "channel-guard" before the page explains them, and "approves it first" does not say who approves what | line 385 |
| **Developer.** `git clone` from a local path into an empty folder, `pnpm install`, `pnpm test`, typecheck, lint | Works as the README says | Held: install 2 s with a warm cache, 368 of 368 tests in 27 s, no lint or type errors, clean `git status` | README, "Check it in 5 minutes" |
| `pnpm demo` in that clone, before `run.sh` | A short message that says what to do first | **Problem.** A stack trace with `Error: Missing SUBMITTER_SECRET: run scripts/deploy-testnet.sh or set it in the environment`. `pnpm gateway` prints one clean line. The README and OPERATIONS name `pnpm demo` without saying `run.sh` comes first | `src/demo/server.ts`; README "Use it in your own app" and "Two-minute phone check"; `docs/OPERATIONS.md` line 53 |
| `pnpm demo` with the deployed contract IDs and throwaway keys that own nothing | The page loads and explains the problem | **Problem.** The page loads with no layout or axe problems at 1280, 380 and 320 px. But it says "Could not read the chain (server answered 500). Check that the demo server is running." The server was running and had answered `Account not found: G…` | line 1077 |
| The owner panel's name in OPERATIONS | The same as on the page | **Problem.** The doc says "Who holds the leash?", the page says "You hold the leash" | `docs/OPERATIONS.md` line 69 |
| **Keyboard only.** Tab through the whole page at 1280 and 380 px | Every stop is visible and in order, no trap | Held: 89 and 76 stops, all with a focus ring (the video draws its own). The skip link works. From page load to a verdict: 14 and 9 keys | local build |
| Press "Try it on testnet" or "Send it for real" with the keyboard | Focus stays near the answer | **Problem.** Focus drops to the page body, because the button is disabled while it waits. After a real send, the next Tab skips the new transaction link and lands on "The provider disappears" | line 907 |
| **Screen reader.** Landmarks, names, heading levels, groups, labels | Everything has a name and an order | Held | `test/landing-users.test.ts`; Chromium accessibility tree |
| axe-core 4.14.1 on the page as it loads, light and dark, 1280 to 320 px | No violations | Held: 0 violations | local build |
| axe-core after four tries | No violations | **Problem.** Older verdicts fade to 50%, so their text falls to 2.37:1 in light and 2.89:1 in dark. 4.5:1 is needed | line 247 |
| What is announced after each try | Only the new verdict | **Problem.** The result area is read as one block (`atomic: true` in the accessibility tree), so the fourth try reads all four verdicts, 144 words instead of 58 | line 667 |
| What is announced while it waits | "Asking testnet…" | **Problem.** The note changes on screen but is not a live region | line 636 |
| **Slow 3G** (400 kbit/s, 2 s delay) | Text first, then the box works | Partly. First paint 4.3 s, recorded attacks 8.9 s. **Problem:** a tap on a case before the scripts arrive does nothing and says nothing (seen at 3.0 s, scripts ready at 6.5 s) | line 841 |
| Google Fonts never answers | The page shows with a system font | **Problem.** Blank page. Nothing painted and no text parsed after 20 s on a fast connection. If the fonts are refused at once, the page is fine | line 29 |
| `motion.js`, used only for animation, never answers | The try box still works | **Problem.** The try box and the theme button do nothing. If the file fails at once, both work | line 841 |
| JavaScript off | The text reads, and the page says what needs JavaScript | **Problem.** "11 attacks. 11 blocked." and "Grouped below" with an empty list under it, a try box whose buttons do nothing, no message, and the date "23 Dec 2026" where the recorded run is 24 Dec | line 614 |
| `proof.json` fails to load | A message and a Retry button | Held for the attacks. **Problem:** the cases show empty brackets, "a new channel was blocked ()" | line 679 |
| The try function is down: 502, 500 with HTML, 404, 429 | Never shown as "Blocked" | Held for all four. The 429 counts down and the button comes back | local build; `test/try.test.ts` |
| The try function hangs | The visitor is told it is slow | Partly. After 20 s it still says only "Asking testnet…". Real sends do say it is slow after 15 s | line 907 |
| Today's shared budget is spent | Explained, not a plain "Blocked" | Held: "Budget used up", with the reason and the reset time | local build |
| **Wrong inputs:** text, lower case, a contract address, HTML as the address | A clear message, focus on the field, no request | Held for text, lower case and HTML. **Problem:** for a contract address `C…` the box says "That is not a Stellar address", which is not true | line 627, the form |
| Address with one wrong letter | The same clear message | **Problem.** "to must be a Stellar address (G…) or random" | `src/live/try.ts`, `parseTry` |
| Amount empty, 0, negative or too large; lock time empty, 0 or too large | A clear message at the field | **Problem.** "usdc must be more than 0 and at most 1000000" and "wait must be between 1 and 10,000,000 ledgers" are parameter names, not the labels on the page. The field is not marked and focus is lost | line 923; `parseTry` |
| Amount 0.00000001, below the smallest USDC unit | Refused, or explained | **Problem.** It is rounded to 0 and shown as "a 1e-8 USDC channel" | `src/live/try.ts`, `run` |
| "Pay directly" with the amount already in the box | A reason why it cannot be sent for real | Partly. "Allowed" for 0.1 USDC, with no real-send button and no reason next to it. The limit of 0.01 is in the intro above | line 627, the form |
| Double click on a case | One request | Held | local build |
| **Spanish speaker with browser translate.** No real translator was run: we made the same page change Chrome makes (text wrapped in `<font>`) with text 25% longer, at 380 px | Layout and try box still work | Held: no overflow, no errors, verdicts still arrive | local build |
| Names and codes under a translator | Addresses, hashes and refusal codes are marked "do not translate" | **Problem.** None is marked. 21 are plain text a translator may change, and so are the names Pepe and Leash Orbit Mou | whole page |
| **Dark mode, 320 px, 200% and 400% zoom, reduced motion** | No sideways scroll, no text under 14 px, no movement | Held. Only the two code blocks scroll inside themselves at 320 px. 0 running animations with reduced motion | local build |

## Not covered

- Real people, a real screen reader (VoiceOver, NVDA), a real phone, Safari and Firefox.
- A real translation by Google or Safari.
- A tap on "Send it for real" on the hosted site. We did not send any transaction.
- `./scripts/run.sh` with a new deployment, and a paid answer on the demo page. Both need funded keys.
- Every stellar.expert page. Six transactions were checked on Horizon instead.
