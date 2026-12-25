# Attacks on the HTTP surfaces

On 2026-12-25 we attacked our own three HTTP surfaces: the OpenAI-style gateway, the demo server and the try box function. The code was commit `4c25756`. Almost everything ran on this machine with throwaway keys and a fake chain. No real payment was sent. The hosted site got 19 requests (10 in the attack, 9 in a second check), and none of them could send a payment.

"Lab" means the real demo app, provider, Pepe and gateway, on a fake chain with throwaway keys. The lab scripts are not in the repository. The tests named below are.

A second, separate check then reproduced the problems and found three more: the misspelt `as` or provider, the 8 WebSockets, and our own tests hanging. "Broke, fixed" means the attack worked before the fix and fails now. We ran the tests named in those rows on the old code too, and they fail there. "Broke, fixed at the merge" means the fix was in a file outside that change (`web/index.html`, `src/provider/listen.ts`, `src/agent/pepe.ts`) and came in when the test fronts were merged (`f044519`, `e5e3827`). No attack moved money or read a key.

| What we tried | What should happen | What happened | Where to check |
|---|---|---|---|
| 18 false Host values (`localhost.`, `127.1`, decimal, hex and octal IP, `0.0.0.0`, wrong port, `user@localhost`, a Cyrillic letter, empty) on the demo and the gateway | 403, no key used | Held: 403 every time | `test/http-attacks.test.ts:94` |
| Forged `X-Forwarded-*`, `Forwarded`, `X-Real-IP`; false, `null`, empty or doubled `Origin`; `Sec-Fetch-Site` cross-site and same-site; HTTP/1.0 with no Host | 403, no key used | Held | `test/http-attacks.test.ts:94` |
| CORS preflight, and every body type a web form can send | No CORS header; the gateway answers 415 | Held | `test/http-attacks.test.ts:122` |
| A hostile page in headless Chromium 159, on `127.0.0.1` and on another `localhost` port: no-cors fetch, forms, beacons, images, scripts, frames, WebSockets | Nothing reaches a key | Held: 0 calls to the keys, 0 vouchers, WebSockets refused | Lab |
| Put the demo page and the landing in a frame on another site | Refused | Held: the demo answers 403, the browser blocks the landing | Lab; headers in `test/site-config.test.ts:10` |
| Request smuggling: Content-Length with chunked, two Content-Lengths, unknown Transfer-Encoding, space before the colon | The hidden second request never runs | Held | `test/http-attacks.test.ts:139` |
| Path traversal, encoded paths, NUL, `/__proto__`; GET, HEAD, PUT, PATCH, DELETE, OPTIONS and TRACE on the routes that use keys; CR LF in a query | 404 or 405; no file, no echo, no new header | Held | `test/http-attacks.test.ts:158` |
| **`GET //` on the demo server, with a foreign Host and Origin, and with this machine's own** | 403, and 400 | **Broke, fixed.** The process ended with `TypeError: Invalid URL`. In Chromium 159 an image on another local page did it, and so did a link or redirect from a page treated as public. Chromium blocked the image on such a public page. Now: 403 and 400, and the demo stays up | `test/http-attacks.test.ts:215` |
| WebSocket to `//` on the demo | The demo stays up | **Broke, fixed.** A program on this machine could end the process. A foreign Origin was refused first. Now it reaches the first provider, like any unknown path | `test/http-attacks.test.ts:229` |
| `GET //` on the standalone provider server | 400 | **Broke, fixed at the merge.** A program on this machine could end the process. A foreign Host was refused first. Now it is a 400 | `test/provider-server.test.ts`, "an address that is not a URL" |
| A web page on another local port opens 8 WebSockets to the standalone provider | Refused | **Broke, fixed at the merge.** All 8 opened, and Pepe then got 429. A page treated as public opened none in Chromium 159. Now the provider refuses a local connection that carries another site's Origin, as the demo server already did. Agents send no Origin | `test/provider-server.test.ts`, "a web page of another site on this machine gets no slot" |
| Ask the demo for a listed file that is missing on disk | 404 | **Broke, fixed.** The process ended with `ERR_HTTP_HEADERS_SENT`. These files are in git or come with `pnpm install`, so a normal clone did not hit it | `test/http-attacks.test.ts:260` |
| `POST /api/freeze` with no `on`, `on=true`, `on=yes`, `on=01` | 400 | **Broke, fixed.** Each one unfroze Pepe with the owner's key and answered `ok`. Now only `1` and `0` are accepted | `test/http-attacks.test.ts:282` |
| `POST /api/limit?scope=a` with `usdc` missing or empty, or `usdc=0.00000001` | 400 | **Broke, fixed.** Each one removed Provider A's own limit. Now the amount must be plain digits with at most 7 decimals | `test/http-attacks.test.ts:282` |
| `as=Agent` on the freeze and limit routes; `p=zz` or `p=B` on reclaim, cash-out and questions | 400 | **Broke, fixed.** A misspelt `as` signed with the owner's key, and an unknown provider meant Provider A | `test/http-attacks.test.ts:282` |
| Other limits: negative, `NaN`, `Infinity`, Arabic digits, `1,5`, above 100, unknown provider; token counts `0`, `1.5`, `1e3x`, empty | 400 | Held | Lab |
| Hostile gateway bodies: broken JSON, 200,000 brackets, `__proto__`, bad `max_tokens`, 1.1 MB | 400 or 413, no stack trace, nothing paid | Held | `test/http-attacks.test.ts:182` |
| A message whose `role` is `{"toString":1}` | 400 | **Broke, fixed.** It was a 502 "Cannot convert object to primitive value". Nothing was paid | `test/http-attacks.test.ts:182` |
| 40 half-sent bodies at once | The next app is served | Held | `test/http-attacks.test.ts:200` |
| 15 apps wait in the gateway's line, then hang up | Their places are free at once | **Broke, fixed.** The next app got 429 until the running answer ended | `test/http-attacks.test.ts:322` |
| Close the demo page in the middle of a 1,500-token answer | Vouchers stop | Held: 6 vouchers at the hang-up, 6 after 1.5 s | `test/http-attacks.test.ts:358` |
| A client that asks and never reads | Spending stays under the answer's cap | Held: it paid for the 200 tokens it asked for, no more. The server cannot tell it from a slow reader | Lab |
| Two cash-outs in the middle of an answer | The answer stops cleanly | Held: "channel is closing". Both closes failed, because the lab has no RPC to send them to | Lab |
| Hostile HTML in the prompt, the model's text, the model's name, and attack and control verdicts (Chromium) | Shown as text | Held: no script ran | Lab |
| **Hostile HTML in an RPC error, when a top-up is refused or a cash-out fails** | Shown as text | **Broke, fixed at the merge.** The script ran on the demo page, which can call the owner's routes. It needed a hostile or broken RPC. The page put "info" events and the cash-out error into `innerHTML`. Now it escapes them. With the same change in the lab, the script ran 0 times. No test in the repository covers this | Lab, Chromium 159; `escText` in `web/index.html` |
| A line separator (U+2028) in the model's text | Shown | **Broke, fixed.** That piece was paid for but not shown, and the page said it lost the connection | `test/http-attacks.test.ts:298`; Chromium 159 in the lab |
| Hostile HTML in every field the try box shows, `javascript:` links, and the landing's URL (Chromium) | Shown as text | Held: 7 answers and 3 URLs, no script ran | Lab |
| Make Pepe's data folder read-only, then use the gateway | An error with no local path | **Broke, small, fixed at the merge.** The message held the full path of the lock file. No key appeared. Now it names only the error code, such as `EACCES` | `test/protocol-chaos.test.ts`, "could not save the voucher locally: EACCES" |
| A demo that never answers one request, against our own tests | The test fails and the run ends | **Broke, fixed.** The first version of these tests hung. Now it ends in about 10 s with 1 failure | Lab; `raw()` in `test/http-attacks.test.ts:40` |
| Seeded fuzz of the try box: 10,000 requests in two runs, 1,000 in the test | Only 0.01 USDC or less to the approved merchant is sent | Held: 3,779 sent in the two runs, all to the merchant, 0.01 USDC at most | `test/try-attacks.test.ts:87`; `FUZZ_ROUNDS=5000 FUZZ_SEED=1` |
| Make a visitor's browser send for real from another site | Refused | Held: no CORS header, form posts get 403 | `test/try-attacks.test.ts:144` |
| 100 visitors send for real at the same moment | 0.25 USDC at most in one instance | Held: 25 sends, 75 simulated with the reason | `test/try-attacks.test.ts:159` |
| Forged IP headers for more tries, on the function | No extra tries | Held for `X-Real-IP`, `Forwarded` and three more | `test/try-attacks.test.ts:172` |
| A new forged `X-Forwarded-For` on each call to the hosted site (4 calls that can only simulate) | The limit still counts one visitor | Held: 200, 200, 429, 429 | `POST https://leash-orbit-mou.vercel.app/api/try?action=open&to=random&usdc=0.02&send=real` |
| Hosted site: preflight, a repeated `action`, `/vercel.json`, `/.env.testnet`, `/api/package.json` | No CORS header, 400, 404 | Held | `curl` |

## Not proved

- The function counts visitors by the first `X-Forwarded-For` address. Behind another host that does not overwrite this header, the limit could be avoided. It also counts each IPv6 address apart, but the hosted name had no IPv6 address that day.
- We tried only Chromium. Firefox and Safari were not run.
