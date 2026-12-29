# Fixes: what we fixed and why

The full list behind the README's [FIX_NOTES](../README.md#fix_notes).

- **The page was hard to read, looked generic and had no real logo.** See [the design notes](DESIGN.md#design-notes-logo-type-color-and-page-structure).
- **Security: an approval could be saved and used after a freeze** (v1 to v3). See [the hole we found](../README.md#the-hole-we-found-in-our-own-policy).
- **One bad message stopped the provider.** A voucher with an amount that was not a number ended the whole process. Every message is now checked on both sides.
- **Free tokens.** The 32-token credit was counted for each request, so an agent could ask again and again and never pay. A refused second connection also unlocked the channel for a third, so one payment could cover several answers. Credit and the lock now belong to the channel.
- **Fake channels.** The provider now checks the contract's code and that the refund wait leaves time to cash in.
- **A lost voucher could block a channel.** Pepe now saves before it sends, and sends its best voucher again with each request, so both sides agree again.
- **A network error made Pepe open a second channel** and forget the first one, with money inside. It now stops and says why.
- **Pepe waited forever** if the provider hung up.
- **The fee account was also the factory's admin.** It is now a separate account, and each role has its own secrets file.
- **Anyone could close channels on the standalone provider.** Those routes now answer only this machine.
- **Security: a removed provider could still receive money.** `top_up` checked that the channel was known, but not that its provider was still approved. After the owner removed a provider, Pepe's key could keep adding money to a channel opened earlier, up to the daily budget. v1 and v2 have this bug. v3 refuses with `#4104`, and Pepe can still close the channel and get its money back. Two contract tests and `pnpm prove-revoke` cover it.
- At 320 px the "USDC paid" box made the page 5 px too wide. The three boxes now shrink on narrow phones. Earlier checks missed it because they compared against `innerWidth`, which grows with the page; `clientWidth` does not.
- Some texts claimed too much: that every attack is a transaction, and that the contracts stop all eight. Attacks are refused in simulation, and the provider stops the eighth. Texts and video now say so.
- Long labels in the proof lists pushed the transaction chip out of its card at 320 px. The label now wraps and the chip keeps its size.
- When channel-guard refused an open (for example `#4112`), the demo page showed the raw host error. It now names the guard error, the same way the attack cards do.
- **Cancelled answers could lock Pepe out of its channel.** When an app hung up, Pepe did not sign for the last tokens on their way, and the provider counted text it could no longer deliver. After enough cancels, the provider stopped serving the channel. Pepe now settles before it lets go, and undelivered text is not debt. A test cancels 40 answers in a row. This covers apps that hang up on the gateway. Ctrl-C on `pnpm agent` was a separate problem, fixed on 25 December (below).
- **Pepe paid about 40% too much with a real model.** Each piece of text was rounded up to a whole token, and models stream one short word at a time. The mock text had hidden it. Both sides now count the whole answer so far.
- `run.sh` stopped with "missing: cargo" when rustup's `~/.cargo/bin` was not on PATH. Both scripts now add it, and only the first run, which deploys, asks for the Stellar CLI (and for Rust only with `LEASH_BUILD=1`).
- A fresh deployment now approves the second provider itself. It moves the old `data/` folder aside, because channels saved for an earlier deployment belong to another account.
- When Pepe closed a channel alone, the provider lost what Pepe owed it, because nothing cashed the last voucher during the waiting period. Each provider now watches its channels and cashes in time (`Provider.watch`, decided by `shouldCash`, both tested).
- The live demo asked for `/demo-poster.jpg`, which it did not serve (404). The poster and the video are now on the server's fixed list.
- The demo server signs with Pepe's testnet keys, but it listened on every network interface and answered any website. It now listens on `127.0.0.1` only (set `HOST` to change that). It refuses requests whose `Host` is not local (DNS rebinding) or that come from another site (CSRF): by `Origin`, and by `Sec-Fetch-Site` for requests that send no `Origin`, such as an `<img>` pointing at a GET route. WebSocket upgrades included. Questions are capped at 500 characters on the server too.
- Vercel had linked itself to the GitHub repo, so a push deployed the repo root (which has no page) and the landing returned 404. The Git integration is disconnected: only `vercel deploy --prod` from `site/` publishes the landing. The build script keeps `site/.vercel` and writes a `.vercelignore` that leaves out `.env*` files.
- The entrance animation only moves the blocks and never hides them: when the browser pauses animations in a background tab, the content stays visible.
- The attack labels went from 11 px to 12 px, the minimum.
- The data blocks show skeletons while loading. A failed state request shows the cause and a Retry button. The answer area explains what will appear before the first question.
- The mock LLM is named in red at the top, not only inside the answer text.
- The attack score counts blocked attacks out of the ones that have run, not out of eight, so one run never looks like seven leaks.
- Light and dark mode. Before, a dark system setting still showed the light page.
- Added the missing share metadata: a 1200×630 share image (`web/og.png`), an Apple touch icon, a manifest, `robots.txt` (keeps `/api/` out of crawlers) and an SVG icon. These are served from a fixed list in the demo server, so no request path ever reaches the disk.
- An empty question now shows its error under the field (`role="alert"`) instead of in the status line.
- The transaction and contract links, and the channel link, were 30 px tall. They are now 44 px tap targets.
- The budget meter animates with `transform` instead of `width`.
- The static landing page on Vercel has a canonical URL, absolute share-image URLs, a sitemap and `robots.txt`. It says that the data is a recorded testnet run, and links each number to its transaction.

## From the testing round of 25 December

What we attacked and how: [TESTING.md](TESTING.md). The full lists are in [evidence/testing](evidence/testing/).

- **Security: a stranger could lock Pepe's channel.** A channel's address is public, and the provider gave 32 tokens of credit to anyone who named it. Now it sends a random number first, and the client must sign it with the channel's voucher key.
- **A deposit could be forgotten.** When an RPC node was behind and answered "not found", Pepe marked the channel closed and made a second deposit. Now only the chain's own clock closes an open whose result is unknown, and a channel that turns up later is open again.
- **A provider could be paid for text sent after `done`.** Pepe signed for it and did not report it. Now nothing counts after `done`.
- **Interrupted answers locked the channel.** Each Ctrl-C or kill on `pnpm agent` left a few tokens unpaid, and at 32 the provider refused the channel. Now the provider says what is unpaid and Pepe's next answer settles it, up to 32 tokens in the life of a channel.
- **One failed disk write ended the provider.** Now it ends that answer only, and nothing new is served until a write works.
- **An RPC that never answers held Pepe and the watcher.** Each request now ends after 10 seconds.
- **The watcher stopped cashing when the refund wait ended.** It now goes on until the channel is empty.
- **`GET //` ended the demo and the provider.** It is now a 400. A web page on another local port could also take all 8 of the provider's connections; now it gets none.
- **A misspelt request turned the freeze off or removed a limit** on the demo server, with the owner's key. Now only exact values are accepted.
- **Text from an RPC error could run as a script on the demo page.** The page now escapes it.
- **Money paid for an answer that then failed was missing from the gateway's total.** It is counted now, and the error says how much.
- **The gateway opened a channel with no provider listening.** It now checks first.
- **`pnpm attacks` could open a real 6 USDC channel** if the owner's limit allowed it, and read the merchants from a file. It now reads the rules from the chain and only simulates that attack.
- **`pnpm reclaim` left the second provider's channel open** without saying so. It now covers every provider.
- **A second `/close` on a channel cost a fee and paid nothing.** It is refused now.
- **A model server's bad data broke paid answers:** early ends, wrong token counts, text that is not text, very long lines. Each is now a clear error or is ignored.
- **The landing stayed blank if the font server did not answer,** and the try box needed the animation script. Neither blocks the page now. Input errors, keyboard focus and screen reader messages were fixed too.
- **Tests that missed bugs.** With the provider's voucher signature check removed, every test still passed. 27 new tests cover the gaps we found.

## From the code review of 29 December

Four AI reviewers read the code by area and other agents tried to refute what they found. Each fix below has a test or was reproduced before and after. No contract source changed.

- **A small old debt could block a channel.** After a dropped connection with 20 tokens unpaid, a model that sends 20-token batches could not send the first one: it did not fit in the 32-token window beside the debt, and Pepe, shown nothing, signed nothing. Every later question failed the same way. The provider now asks for the debt before it waits.
- **Two provider processes on one data folder could cash an old voucher.** The one that closed used the voucher in its memory, not the higher one the other had saved, and a close is final. It now reads the file first, even while a client holds its connection open.
- **A mistyped `--dry-run` sent the real transaction,** and extra addresses were dropped without a word (`pnpm run owner`, `pnpm freeze`, `pnpm unfreeze`, `pnpm approve-provider`). Anything unknown is now refused before a key is read.
- **The demo could say "All blocked" when no attack had run,** if the list of attacks had not loaded. The button now waits for it.
- **The demo page:** an answer about one provider could be drawn under the other; a read error stayed on screen after *Retry* worked, or covered the link of a good close; the score kept the result of an attack whose second run failed; the keyboard lost its place after each question.
- **The sliding pill of the try box had not been shown since 25 December:** a comment in the middle of a line hid the code after it.
- **`record-proof.mjs` recorded an attack that never ran as "not blocked".** It now stops and writes nothing.
- **A request over 1 MB to the gateway was sometimes cut** instead of answered with a 413. The rest is now read before the answer.
- **Documented, not fixed (it needs new contract code):** on a wallet that does not call `assert_settled`, changing the token of a rule with open channels can strand money ([SECURITY.md](../SECURITY.md#known-limits-not-vulnerabilities-on-their-own)). Also corrected: what renews a provider's cap.
- **Left for later:** taking over the lock of a process that died is not atomic. If two processes arrive at the same moment, one of two writes can be lost (6 of 40 rounds in a stress test that starts both at once).
