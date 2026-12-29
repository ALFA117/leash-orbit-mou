# Operations: run it, use it, control it

The long version of the README's [Run it](../README.md#run-it) section: every step, the OpenAI-style API, the owner's controls from the terminal, the attacks and the try-it box, and the two-minute phone check. Every command is also listed in [AGENTS.md](../AGENTS.md).

## How to run, step by step

1. **Install the tools.** Node 22.12+ and pnpm 11 or newer (with no pnpm, or an older one, `run.sh` uses `npx -y pnpm@12.23.0`; type that in place of `pnpm` for the other commands too). The first run deploys your own copy of every contract to testnet, so it also needs Stellar CLI 30+ and curl. It deploys from the code already installed on testnet (`stellar contract deploy --wasm-hash`), so it needs no Rust. `LEASH_BUILD=1 ./scripts/run.sh` builds from source first and needs Rust through rustup: `rust-toolchain.toml` pins Rust 1.100.1 with the `wasm32v1-none` target, and rustup installs it on first use. If one of the 5 code entries is no longer live on testnet, the deploy builds from source too; that fallback has not been tested against an expired entry. `run.sh` checks all of this first and lists everything missing at once, each with the command that installs it.

   **Linux / WSL:** the scripts are bash and need no Mac tools; CI runs the whole deploy on `ubuntu-latest`. On Linux, take the Stellar CLI from its release tarball (`run.sh` prints the link for your CPU) and Node from nodejs.org or your package manager. On Windows, clone and run everything inside WSL2 (Ubuntu), not in PowerShell or Git Bash.
2. **Optional: start a model.** In another terminal, `pnpm llm` runs Qwen2.5-1.5B with llama.cpp (`brew install llama.cpp` on a Mac; on Linux or WSL2, a build from [its releases](https://github.com/ggml-org/llama.cpp/releases) or your package manager, with `llama-server` on your PATH; the first run downloads 1.1 GB). It is free and needs no account. A running Ollama is found too, and `LLM_BASE_URL`, `LLM_MODEL` and `LLM_API_KEY` point to any other server with an OpenAI-style API. With no model running, the provider uses mock text and labels it in every answer. Start `pnpm llm` before `./scripts/run.sh` for real answers. If the model comes up later, the provider looks for it again when you ask or the page refreshes, with at most 10 seconds between looks, and switches from the mock without a restart. A question asked right after the model starts may still get the mock once.
3. **Optional: settings.** Nothing is required. Every variable the code reads is listed, with its default and without secrets, in [.env.example](../.env.example) and in [AGENTS.md](../AGENTS.md#environment). The deploy writes the keys itself, one gitignored `.env.testnet*` file per role. A fresh deploy approves one merchant for direct payments: a new `lom-merchant` identity, funded by friendbot with a USDC trustline, with `MAX_PAYMENT` 0.1 USDC. `MERCHANTS=G...,G...` approves your own merchants instead (each needs a testnet account with a USDC trustline; the deploy checks this and stops before sending anything if one is missing). `MERCHANTS=none`, or `MAX_PAYMENT=0` with `MERCHANTS` unset, turns direct payments off. `MAX_PAYMENT` is capped at `DAILY_LIMIT`.
4. **Run one command.**

   ```bash
   ./scripts/run.sh
   ```

   The first run deploys the contract code already on testnet, by wasm hash, so it needs no Rust (`LEASH_BUILD=1 ./scripts/run.sh` builds it from source first; add `VERBOSE=1` for cargo's full output). Friendbot funds new identities, USDC comes from a swap on the testnet DEX, Pepe's account gets 10 USDC and starts with one approved merchant (0.1 USDC per payment at most), and the owner approves a second provider. Later runs only start the demo. Then open http://localhost:8787.
5. **Check it.** `pnpm attacks` in another terminal runs the 11 attacks against your deployment and exits 1 unless all 11 are blocked and the control payment is allowed. The fresh deploy's merchant lets every one of them run: attack 7 pays it 0.2 USDC, over the 0.1 USDC cap, and the control pays it 0.01 USDC (both simulated only). If you deployed with `MERCHANTS=none`, attack 7 and the control report *not run: needs an approved merchant (deploy with MERCHANTS)*. They prove nothing either way and do not fail the run, and attack 8 hides its open under `close_start` on Pepe's channel instead.

   The same path runs on a clean GitHub runner in [`fresh-deploy.yml`](../.github/workflows/fresh-deploy.yml): a new deployment with new identities, one paid answer, then the attacks. Its run on 2026-12-24 passed: [11 of 11 attacks blocked, the control payment allowed](https://github.com/ALFA117/leash-orbit-mou/actions/runs/51669048046).

### Clean up afterwards

The deploy creates local Stellar identities named `lom-*` (or `$LEASH_ID_PREFIX-*`) and gitignored secrets files, and it replaces `deployments/testnet.json` with your deployment. `data/` (or your `LEASH_DATA_DIR`) keeps Pepe's local channel records. On a first run, `LEASH_ID_PREFIX=audit ./scripts/run.sh` names the identities `audit-deployer`, `audit-provider` and so on. The prefix only keeps the Stellar identities apart. One checkout holds one deployment: `run.sh` deploys only when `.env.testnet` is missing (with keys present it says the prefix has no effect), and a deploy writes `.env.testnet*` and `deployments/testnet.json`. For a second deployment, use a second clone with its own prefix; it can share the same `XDG_CONFIG_HOME`. If you run `scripts/deploy-testnet.sh` by hand in a checkout that already has keys, it first renames the old secrets files to `.env.testnet*.prev-<timestamp>`, so the earlier owner key is kept.

The command below removes all of that without asking: `stellar keys rm` asks once per identity unless you pass `--force`. Run it with the same `XDG_CONFIG_HOME`, `LEASH_DATA_DIR` and `LEASH_ID_PREFIX` you deployed with (the same shell, or export them again first). The Stellar CLI keeps identities in `$XDG_CONFIG_HOME/stellar`, else `~/.config/stellar`, so without them the loop removes the default config's `lom-*` identities instead. Do not run it on a machine whose identities with that prefix hold keys you want to keep, for example the machine that runs the live demo. `lom-provider-2` only exists if the owner approved the second provider (`approve-provider.ts`); a missing identity is skipped quietly.

```bash
for k in deployer submitter provider funder owner-fees merchant provider-2; do stellar keys rm --force "${LEASH_ID_PREFIX:-lom}-$k" 2>/dev/null || true; done
rm -f .env.testnet*
git checkout deployments/testnet.json
if [ -z "${LEASH_DATA_DIR:-}" ]; then rm -rf data; elif [ -d "$LEASH_DATA_DIR" ]; then find "$LEASH_DATA_DIR" -maxdepth 1 \( -name 'pepe-channels.json*' -o -name 'provider-vouchers*.json*' -o -name 'costs-payer.json*' -o -name 'prev-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9]*' \) -exec rm -rf {} +; fi
find . -maxdepth 1 -name 'data.prev-[0-9]*' -exec rm -rf {} +
```

`rm -f .env.testnet*` also removes the `.env.testnet*.prev-<timestamp>` copies a repeated deploy keeps. The default `data/` folder holds only this project's files, so it goes whole. In a `LEASH_DATA_DIR` of your own, only the files this project writes go, with their `.lock` and `.tmp` siblings, and the `prev-<timestamp>` folders each deploy moves old records into; other files stay. The last line removes the `data.prev-<timestamp>` folders a deploy leaves next to `data/`. Each line runs on its own, so it also works when pasted into zsh.

### Tests

`pnpm test:contracts` builds the wasm, then runs `cargo test --locked --workspace`: 149 contract tests: 121 of ours (channel-guard 112, pepe-account 9) and 28 that came with the vendored stellar-experimental channel (26) and factory (2). The channel-guard tests build real authorization trees; `mock_all_auths` only sets the scene (registering, minting), and a stand-in verifier accepts the signatures, while the real Ed25519 verifier runs on testnet. One of them runs a seeded random sequence of operations with real auth and checks every invariant after each step; `LOM_SEQ_SEED` picks another seed. Another plays a thief with the agent key and compares every answer with a second model of the rules (`LOM_MODEL_SEED`, `LOM_MODEL_STEPS`). `pnpm test` runs 609 TypeScript tests, none skipped. `pnpm lint` runs Biome. `pnpm smoke` checks the live landing and testnet without keys.

More commands are in [AGENTS.md](../AGENTS.md). What changed and when is in [CHANGELOG.md](../CHANGELOG.md). CI runs both test suites on every push. What we attacked and what is still open: [TESTING.md](TESTING.md).

`pnpm exec tsx scripts/use-cases.ts` runs 20 user journeys for real on your own deployment, about 8 minutes, with the demo stopped. It spends about 1.7 USDC of the day's budget, changes the owner's settings and Pepe's voucher key, and puts the settings back. It refuses to run on the project's live deployments. `--list` shows the cases.

## Use it in your own app

`pnpm gateway` gives you an OpenAI-style API on your machine. An app that already uses the OpenAI SDK changes one line, and Pepe pays for each answer per token, inside the limits its owner set on-chain:

```ts
const ai = new OpenAI({ baseURL: "http://127.0.0.1:8788/v1", apiKey: "not-needed" });
```

After the first `./scripts/run.sh`, which makes the keys, try it with three terminals: `pnpm demo`, `pnpm gateway`, `pnpm example`. The last one is [a small app](../examples/openai-app.ts) written with the official SDK.

- **Streaming and full conversations work.** Each answer also says what it cost, in a `leash` field.
- **The channel refills itself.** When too little is left for the next answer, Pepe tops the channel up, and channel-guard counts that in the same daily budget.
- **If the leash refuses, the app gets a normal error:** HTTP 402 with the reason, for example `channel-guard #4104 ProviderNotApproved`. The leash acts on-chain, so it refuses when Pepe needs a new channel or a top-up. Money already in an open channel can still pay that approved provider, up to the deposit.
- **See a refusal:** `pnpm reclaim` (about a minute), `pnpm freeze`, `pnpm example`, then `pnpm unfreeze`. Reclaim first, because money already in an open channel can still pay while Pepe is frozen. The example prints the reason and exits 1.
- **If no provider answers, nothing is locked:** the app gets HTTP 502 before Pepe opens a channel. The same happens when the provider announces another address than the one Pepe pays, or a price above Pepe's ceiling. The gateway skips this check for 10 seconds after an answer; a price raised in that time is still refused before any token is paid, but a top-up may already be locked. If an answer fails halfway, the error says how much was already paid.
- **To pay another approved provider,** set `PROVIDER_URL` and `PROVIDER_ADDRESS` (its `G...` address) for `pnpm gateway` or `pnpm agent`. With `pnpm demo` running, provider B is at `ws://localhost:8787/b`.
- **If the app hangs up, the spending stops.**
- **Only this machine can use it.** Other web pages are refused. Set `LEASH_GATEWAY_KEY` to also require a key from local apps.

On testnet (2026-12-16), three requests, two of them from the example app: Pepe opened a 0.02 USDC channel ([`24c89d68…`](https://stellar.expert/explorer/testnet/tx/24c89d687f886b02aec437829a5a4a311ab81c92051e95d9ef01ab2e27e3d298)), topped it up by itself ([`c7683c60…`](https://stellar.expert/explorer/testnet/tx/c7683c600f21697354ca816527103aca61921ec656608565156f202f22af8eae)), and the provider cashed 0.0031 USDC for 31 tokens ([`1ef18c39…`](https://stellar.expert/explorer/testnet/tx/1ef18c39c38ffb09a3f2c736e5f56444952d49c4f0feef8c7edcf5d64f8cdf32)). Then the owner froze Pepe ([`a25abb17…`](https://stellar.expert/explorer/testnet/tx/a25abb173223e5b42651aab310e61abb038dd7798f91ef9f865913b99c2e11d8)) and the next request, which needed a top-up, got the 402.

**Not supported yet, and refused with a clear error:** tools, images, JSON mode, `stop` and several answers per request. `temperature` and similar settings are ignored. `max_tokens` goes up to 2,048 and a conversation up to 20,000 characters. One channel serves one answer at a time, so simultaneous requests wait their turn.

## Owner controls and recovery

**Fair close.** Each provider watches the channels it holds vouchers for. When Pepe starts a close, the provider cashes the last voucher during the 12-ledger window. The same call sends Pepe the rest, so nobody waits and nobody loses money.

**Owner controls.** On the demo page, "You hold the leash" changes the daily limit with the owner's key (`set_daily_limit`), or one provider's share of it (`set_provider_limit`, 0 removes the cap). The provider picker shows each cap as "spent/limit today". "Try as Pepe" sends the same call signed with the agent key, and it is refused. An open over a provider's cap fails with `#4112 ProviderBudgetExceeded`, even when the daily budget still has room.

### Owner controls from the terminal

With the owner's key only. `pnpm run owner <command>` loads `.env.testnet.owner` and nothing else: it never reads Pepe's agent key (`.env.testnet`) or voucher key (`.env.testnet.vouchers`), and tests run `pnpm run owner`, `pnpm freeze` and `pnpm approve-provider` as separate processes with only the owner's file present and check every secrets file they open. Every write is a call to channel-guard signed through the owner rule (rule 0) of Pepe's smart account. `pnpm freeze`, `pnpm unfreeze` and `pnpm approve-provider` use the same code.

| Command | What it does |
|---|---|
| `status` | read-only: daily limit and today's spend, the freeze, Pepe's USDC balance and each channel that still holds money (from channel-guard's events, which the RPC keeps for about 7 days), each provider with its own cap and today's spend, merchants and `max_payment`, terms, the voucher key, how long the guard's code, instance and the rule's entries stay on-chain, and whether the fee payer is funded |
| `freeze`, `unfreeze` | the emergency stop (`set_frozen`) |
| `approve <G...>`, `remove <G...>` | add or remove a provider (`set_providers`) |
| `limit <usdc>` | the daily limit (`set_daily_limit`); refused before signing if it would be under `max_payment` |
| `provider-limit <G...> <usdc>` | one provider's daily cap inside the daily limit (`set_provider_limit`); 0 removes it |
| `merchants <G,G,...\|none> <max_usdc>` | who Pepe may pay directly and the most per payment (`set_merchants`); 0 turns direct payments off |
| `terms`, `terms set <factory> <token> <wait>` | show, or change, the channel factory, the token and the longest refund wait in ledgers (`set_terms`) |
| `keep-alive` | renews the rule's params, freeze flag and day counter (`keep_alive`); anyone may call it, so the owner's key does not sign |

Amounts are USDC with up to 7 decimals (`0.1` is 1,000,000 base units). Add `--dry-run` to any write: the owner's key signs and the network simulates the call, but nothing is sent, so you see channel-guard's answer first. Fees are paid by `FEE_PAYER_SECRET` if the owner file or the environment sets it, otherwise by the owner's own key used as a plain Stellar account. `scripts/deploy-testnet.sh` creates and funds a fee payer for the owner (`lom-owner-fees`) and writes it to `.env.testnet.owner`. If the fee payer has no account, every write (including `pnpm freeze` and `pnpm approve-provider`) stops before it calls the chain and prints the friendbot command to fund it. Refusals are named the same way as elsewhere, for example `channel-guard #4111 InvalidParams`. Type `pnpm run owner`, not `pnpm owner`, which is pnpm's own registry command.

On testnet (2026-12-23 UTC), with only the owner's file: `pnpm run owner freeze` ([`8f1d2fae…`](https://stellar.expert/explorer/testnet/tx/8f1d2fae4e26d30f9aa2f65d491e7e042bdf57218adf04be273591d8a3876cec)), `pnpm run owner unfreeze` ([`e4aa9f23…`](https://stellar.expert/explorer/testnet/tx/e4aa9f233e22acd0725db0ab5da267cdac026874e2f2362bb78fbbe0fbf8a6e2)) and `pnpm run owner keep-alive` ([`d1d46376…`](https://stellar.expert/explorer/testnet/tx/d1d4637690944144ca5314be3695befb0dfa569806c649d66eb9143a4991f2ef)), all paid by the owner's own key as a plain account.

**Emergency stop.** "Freeze Pepe" on the demo page, or `pnpm freeze`, sets channel-guard's frozen flag with the owner's key (`set_frozen`, since v5). Pepe can then open no channel and add no money to one (`#4114 Frozen`), but it can still close channels and get its money back. The provider list, the limits and today's spend are not touched, so `pnpm unfreeze` puts everything back as it was, and approving a provider while frozen does not unfreeze Pepe. Before v5 the freeze emptied the provider list. Money already in an open channel stays spendable until it closes, so follow a freeze with `pnpm reclaim`. `pnpm freeze` pays its fee from the owner's fee payer (see above), so fund it once before you need the emergency stop: `pnpm run owner status` shows whether it is funded.

**Agent key stolen?** Run `pnpm rescue`. A freeze alone is not enough: while frozen, the stolen key can still call `close_start` again and again, and each call starts the refund wait again, so your money does not come back. `pnpm rescue` uses only the owner's key. It freezes Pepe, removes the agent's whole rule from Pepe's account (`remove_context_rule`, never `remove_policy`), then closes every open channel, waits and takes the refunds.

1. `pnpm rescue` shows what it would do and sends nothing.
2. `pnpm rescue --yes` does it and prints each transaction hash. If it stops halfway, run it again: it does only what is left.
3. It takes back the channels in Pepe's book (`pepe-channels.json` in `data/` or `LEASH_DATA_DIR`) and the ones in channel-guard's events, where a thief's channels show up too. The RPC keeps events for about 7 days. If a thief may have opened a channel before that, add its id: `pnpm rescue <C...> --yes`.

After this Pepe cannot pay until you install a new agent rule with a new key (`add_context_rule`, with channel-guard as its policy) and write its id and key in `deployments/<network>.json` (`agentRuleId`, `agentPublicKey`). `pnpm rescue` removes the rule named there, so keep it up to date. If the account has other rules, the command names them. The money stays in Pepe's account, under the owner's key. Two runs on testnet, with a thief playing against it: [evidence/testing/rescue.md](evidence/testing/rescue.md).

**A second provider.** `pnpm approve-provider` creates a second testnet provider and has the **owner's** key add it to channel-guard (the owner's fee payer pays; see above). The demo page then shows a picker: Pepe can pay either one, and one daily budget covers both.

**Provider vanished?** `pnpm reclaim` (or the "Reclaim" button on the demo page) gets Pepe's money back without the provider's help. Pepe starts the close and the provider gets 12 ledgers, about a minute, to cash Pepe's last voucher. Then Pepe takes back the rest. `pnpm reclaim` goes over every provider Pepe has a channel with. channel-guard allows both calls only on channels it saw Pepe open. A recorded run is on the landing page.

**Landing page.** `node scripts/record-proof.mjs` runs the attacks and the control payment against a running demo and writes `web/proof.json`. `node scripts/build-site.mjs` builds `site/`: the same page in static mode, reading that file, with no server and no keys. Deploy it with `cd site && vercel deploy --prod`.

## The attacks and the try-it box, in full

The long version of the README's [Attacks, 11 of 11 stopped](../README.md#attacks-11-of-11-stopped).

**Try it yourself, no setup.** The landing's [Try to make Pepe overspend](https://leash-orbit-mou.vercel.app/#try) box asks a second smart account, *public Pepe*, to pay whoever and however much you choose. Its agent key is published in [deployments/public-pepe.json](../deployments/public-pepe.json) on purpose, and it holds 1,000 testnet USDC under a 0.5 USDC daily budget. The request is signed with that key and simulated in enforcing mode by a small Vercel function ([src/live/try.ts](../src/live/try.ts)), so channel-guard answers on testnet and nothing is sent, except the one real case below. The function holds no secret of ours. Five one-tap cases, each run live on testnet when tapped: a channel to a stranger (#4104), a channel over the daily budget (#4105), a channel whose payments a thief's key signs (#4115), and a direct payment to the approved merchant of 0.01 USDC (allowed while today's shared 0.5 USDC budget lasts; it resets at 00:00 UTC) or 0.2 USDC (#4117, over its 0.1 USDC cap). Each visitor gets a few tries a minute, because the testnet RPC is shared; only requests that parse count, and a refused request says how many seconds to wait. From the command line: `pnpm try-public open random 0.1 12`.

**One case can be sent for real.** When the approved-merchant payment of 0.01 USDC or less is allowed in simulation, the answer offers a second button, "Send it for real". Only that tap sends: it calls `POST /api/try?...&send=real` with the header `x-leash-send: real`. A `GET` never sends, so loading the page or following a link cannot spend. Another website cannot send one from a visitor's browser either: the custom header makes the browser ask the function first (a CORS preflight), the function never says yes, and a request the browser marks cross-site is refused. It is live on the hosted site since 2026-12-24 21:20 UTC (first hosted send [`7d4a535e…`](https://stellar.expert/explorer/testnet/tx/7d4a535e07a1e645d50fe7f3cb4209ac40176d72ef7c4700953f4b16a1c70764)), and `pnpm smoke` checks that the hosted box offers it (with a `GET`, never a real send). The function ([`tryReal` in src/live/try.ts](../src/live/try.ts)) stores nothing between requests, and every Vercel instance applies the same caps:

- only a direct payment to the approved merchant, of 0.01 USDC or less;
- before sending, it reads public Pepe's `spent_today` from channel-guard (a read-only simulation) and sends only while `spent_today` plus the amount stays at or under 0.25 USDC, half the 0.5 USDC daily budget. Past that it simulates and says "Real sends paused until 00:00 UTC to keep the box working". It reads `spent_today` again when the send's turn comes, so sends that arrive together in one instance cannot pass 0.25 USDC. Vercel may run several instances, so across them the box stops at about 0.25 USDC a day; channel-guard's on-chain 0.5 USDC daily budget is the hard limit;
- the per-visitor limit of a few tries a minute still applies, and real sends have their own: 2 a minute per visitor, per instance (best effort, as Vercel may run several);
- a real send must be handed to the network within 20 s and is valid for at most 20 s, and the box answers within 55 s (the function may run 60 s). If no ledger took it before its time limit, the box says no USDC moved and lets the visitor try again. If the result is unclear, the answer carries the transaction hash and link; if nothing was handed over, it says nothing was sent;
- channel-guard still checks the payment on submit, like any other.

The XLM fee is paid by the agent key used as a plain Stellar account, `GCBZUDUB2MYIEVWXGJI4WAVADPC46JGBRKOW2L2D3M7GLYPRGS5N5D4Q`, funded by friendbot. Its secret is the same published key, so the function still holds no secret of ours. Anyone can use, empty or change that account too. Before each real send the function reads it and checks that it has at least 5 XLM it can spend above its reserve, that the public key can still sign for it, and that it has sequence numbers left. If not, real sends stop, the box says "Real sends are off" and simulates. If testnet refuses the transaction itself (for example txInsufficientBalance), the box says nothing was sent and gives the code. A transaction that reached a ledger and failed there shows its hash. `pnpm smoke` checks the account's balance; if it was deleted or emptied, `curl "https://friendbot.stellar.org/?addr=GCBZUDUB2MYIEVWXGJI4WAVADPC46JGBRKOW2L2D3M7GLYPRGS5N5D4Q"` creates it again or adds testnet XLM; if friendbot refuses, send it testnet XLM from any account. The answer carries the transaction hash and a stellar.expert link. Under the box, a line counts public Pepe's real payments to the merchant, read live from Horizon testnet in the browser (no database).

The first two real sends, made on 2026-12-24 through the same function run locally (testnet): [`4a386ad0…`](https://stellar.expert/explorer/testnet/tx/4a386ad0f05bf953c517bcfc70ae1a6c79bdc9de6e9e82c1c26807a08f7ab0da) and [`4ca9d620…`](https://stellar.expert/explorer/testnet/tx/4ca9d62060b266a8abab3e27bb019ee8ec027d402a21b42307fce4a95c14ff09), 0.01 USDC each from public Pepe to the merchant. The first from the hosted site, tapped on https://leash-orbit-mou.vercel.app/#try after the deploy: [`7d4a535e…`](https://stellar.expert/explorer/testnet/tx/7d4a535e07a1e645d50fe7f3cb4209ac40176d72ef7c4700953f4b16a1c70764) (successful on Horizon, 2026-12-24 21:20 UTC).

`pnpm attacks` (or the buttons on the demo page) signs each attack with the real keys. It sends each one through simulation in enforcing mode, which runs the same `__check_auth` path the network runs on submit. Attacks 2, 7 and 8 only simulate: even if the guard allowed one, nothing would be sent. The daily limit, the merchants and `max_payment` are read from the chain, so attack 2 asks for 1 USDC more than the limit in force. If the USDC contract refuses that first because Pepe holds less, it asks again for 0.1 USDC more than what is left of today's budget. Not all 11 are stopped by channel-guard. channel-guard stops 7: attacks 1 to 4 and 6 to 8 (attack 8 through pepe-account's `assert_settled` call). The Soroban host stops attack 5: Pepe's key cannot call its own rulebook, because the guard is the agent rule's own policy and the host refuses the re-entry. The channel contract stops 9 and 10, a forged and a replayed voucher. The provider stops 11, off-chain, at the 32-token credit window.

After the attacks comes one **control, not an attack**: Pepe pays the approved merchant 0.01 USDC, inside every limit. It must be allowed, so the run shows the leash is not just refusing everything. It is only simulated and never submitted by us, and it is not counted in "11 of 11". The signed authorization does reach the testnet RPC inside the simulation request, so on a simulation-only run signatures expire two ledgers ahead (about 10 seconds) instead of the usual 60 (about 5 minutes). `pnpm attacks` exits 0 only when every attack is blocked and the control is allowed.

## Two-minute phone check

After the first `./scripts/run.sh`, start the demo with `HOST=0.0.0.0 pnpm demo` on a network you trust, because it signs with the testnet keys. Then open `http://<your-mac-ip>:8787` on the phone.
1. There is no sideways scroll.
2. *Ask and pay* fills the screen width and the answer appears highlighted as it is paid.
3. *Run all 11 attacks* marks all eleven as *Blocked*, and the control payment under them as *Allowed*. This needs a deployment with a merchant, which `./scripts/run.sh` approves by default; with `MERCHANTS=none`, attack 7 and the control say *needs an approved merchant (deploy with MERCHANTS)*.
4. *Provider cashes out* shows a transaction link that opens stellar.expert.
5. Every button is easy to hit with a thumb.
6. The sun and moon button switches light and dark, and the choice stays after a reload.
7. With *Reduce motion* turned on, nothing on the page moves.
