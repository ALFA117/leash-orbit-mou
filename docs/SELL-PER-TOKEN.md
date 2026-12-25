# Sell an AI model per token

A guide for providers: put our provider in front of any model server that speaks the OpenAI-style `/chat/completions` API, and get paid in USDC for every output token while it streams, and for the prompt if you choose. Testnet only, not audited.

## Summary

- **You gain:** payment per output token as you stream, no accounts or invoices, and you cash the channel when you want.
- **Price:** a setting. `PRICE_PER_TOKEN` per output token, default 0.0001 USDC (`LIST_PRICE`, a demo price). Pepe pays at most its own `MAX_PRICE_PER_TOKEN`. Prompts are free unless you set `INPUT_PRICE_PER_TOKEN`.
- **Unpaid output:** at most about 32 tokens per channel (`CREDIT_TOKENS`).
- **Main risk:** prompts are free by default. `MAX_INPUT_TOKENS` caps each prompt before the model runs, and `INPUT_PRICE_PER_TOKEN` makes the agent pay for it ([Input tokens](#input-tokens)).
- **Cash out:** `POST /close` from your own machine at any time; the watcher also cashes for you when the agent starts a close.

## What you get

- **Paid while you stream.** The agent signs an off-chain voucher for every batch of tokens. Your provider checks it locally (ed25519, no blockchain call) and keeps the best one.
- **No accounts.** The agent first locks USDC in a payment channel to your address. Your provider checks it on-chain before serving: known channel code, pays you, in USDC, not closing, refund wait of at least 6 ledgers (`refusal`, `MIN_REFUND_WAIT` in `src/provider/provider.ts`).
- **Proof before credit.** Before it serves, your provider asks the agent to sign a random number with the channel's voucher key, so a stranger who only knows the channel's address gets nothing. Put TLS in front of the provider if agents reach it over the internet. The step was added on 2026-12-25: a Pepe older than that cannot pay a provider that asks for it.
- **One transaction to cash.** The best voucher pays you everything it covers, and the rest of the deposit goes back to the agent. Recorded closes by the provider cost 22,418 to 87,312 stroops (0.002 to 0.009 XLM, [COSTS.md](COSTS.md) and the [market-price runs](evidence/market-run/README.md)). On testnet our provider cashed 0.0031 USDC for 31 tokens this way, for 63,618 stroops ([`1ef18c39…`](https://stellar.expert/explorer/testnet/tx/1ef18c39c38ffb09a3f2c736e5f56444952d49c4f0feef8c7edcf5d64f8cdf32)).

## What you risk

- **Input tokens are free by default.** With the defaults, any agent may send a prompt of up to 4,000 tokens (20,000 characters, `MAX_PROMPT_CHARS` in `src/lib/protocol.ts`) on every request and ask for one paid output token. The only limits are then the rate limits: 120 new connections a minute and 8 open at once per address (`src/provider/listen.ts`). In front of a model that bills you per input token, set `MAX_INPUT_TOKENS` and `INPUT_PRICE_PER_TOKEN` ([Input tokens](#input-tokens)). Then each prompt is paid by a voucher before the model sees it. An agent that hangs up after `ready`, or never pays, gets no output and leaves nothing owed for the prompt, so what it can leave unpaid on one channel is the credit window of output alone.
- **About 32 unpaid output tokens per channel.** The provider streams at most `CREDIT_TOKENS = 32` tokens ahead of payment (`src/provider/provider.ts`), then waits up to 5 seconds for a voucher and ends the answer if none arrives. The window belongs to the channel, so reconnecting does not refill it. That is 0.0032 USDC. Exception: one model batch bigger than the window is still sent, once everything before it is paid.
- **Tokens are estimated.** Both sides count 5 characters of delivered text as one token, so they agree. Your upstream's count can differ.
- **The price is a setting, and the agent has a ceiling.** You set `PRICE_PER_TOKEN` (and `INPUT_PRICE_PER_TOKEN`). Pepe refuses, before it pays for a single token, a provider that asks more than its `MAX_PRICE_PER_TOKEN` (default `LIST_PRICE`) or more per input token than its `MAX_INPUT_PRICE_PER_TOKEN` (default 0). So a Pepe agent must raise its ceiling before you can charge it for prompts, and you cannot raise a price on it silently (`test/price.test.ts`, `test/input-tokens.test.ts`). The smallest price is 1 base unit per token, $0.10 per million ([COSTS.md](COSTS.md#our-list-price-against-open-model-apis)).
- **Stay online during a close.** If the agent starts a close alone, you have its refund wait (Pepe uses 12 ledgers, about a minute) to cash your best voucher. After that the agent can take the whole balance back.
- **Many closes at once.** One fee account cashes about one channel per ledger (about 5 s), and Pepe's refund wait is 12 ledgers. A payer with many used channels can close them together, and you may not cash them all in time. The largest amounts go first. Cash often if you hold many channels.

## Input tokens

Two settings on the provider, one on the agent. `pnpm provider` reads the first two (`src/provider/server.ts`); `pnpm agent` and `pnpm gateway` read the third (`src/agent/cli.ts`, `src/gateway/cli.ts`). The parsers are in `src/lib/price.ts`. The demo (`src/demo/server.ts`) reads all three.

- **`MAX_INPUT_TOKENS`** (default 4,000, the most an open can carry). A longer prompt gets `error: prompt too long: N input tokens, this provider takes at most M` before the provider reads the channel or starts the model. No voucher is asked and nothing is signed.
- **`INPUT_PRICE_PER_TOKEN`** (default 0). The provider's `ready` message then also carries `inputTokens` and `inputPricePerToken`. Right after `ready`, the provider sends a `tokens` message with no text and `tokens: 0` whose `owed` adds the prompt's price. It starts the model only once a voucher pays that amount. With no voucher within 5 seconds, or if the agent hangs up, the session ends, the model never runs, and nothing is left owed for the prompt. So the prompt is never on credit. A channel whose balance cannot pay the prompt plus one output token is refused. The gateway adds the prompt's expected price to a top-up, at the input price the provider last asked (Pepe's ceiling before the first answer).
- **`MAX_INPUT_PRICE_PER_TOKEN`** (Pepe, default 0). Pepe refuses a provider that asks more per input token, before any voucher. Pepe also counts the prompt's tokens itself, with the same 5-characters rule, and refuses a provider that counts more.

Both sides count input tokens as they count output: 5 characters of the prompt's text are one token. Your upstream's count can differ. The prompt is paid even if the model then streams no output. With the defaults, nothing changes on the wire, so recorded runs stay valid. These settings are tested offline (`test/input-tokens.test.ts`) and on testnet (case 17 in [the live runs](evidence/testing/live.md)).

## How to cash, and when

- **Any time:** from the provider's own machine, `curl -s http://127.0.0.1:8787/channels` lists each channel, open ones first, with its `status` (`open`, `closing` or `closed`) and `paid` and `deposited` in base units (10,000,000 = 1 USDC). `curl -s -X POST "http://127.0.0.1:8787/close?channel=C..."` cashes the best voucher on-chain and prints the transaction. It closes the channel; the agent opens a new one next time. A channel that is already closed is refused, because a second close would pay nothing and cost a fee. `status` is what the watcher last saw on-chain: after a restart every channel shows as `open` with `deposited` 0 until the watcher reads it, and one that is closed shows as `closed` after two reads, about 10 seconds. Only this machine may call these two routes (`src/provider/listen.ts`).
- **Automatically:** every 5 seconds the watcher reads each channel it holds a voucher for. When it sees the agent's `close_start`, it cashes the best voucher, and keeps trying after the wait until the channel is empty. Only the wait is sure: after it, the agent can take the money back at any moment (`watch` and `shouldCash` in `src/provider/provider.ts`).
- **Keep the voucher file.** The best vouchers are saved in `data/provider-vouchers*.json` (or `$LEASH_DATA_DIR`). If it is lost, Pepe sends its best voucher again at the start of its next request on that channel. If the agent never comes back, that voucher is gone.

You pay the close fee in XLM from the provider's account, which also needs a USDC trustline.

## Configuration

| Variable | Default | What it does |
|---|---|---|
| `LLM_BASE_URL` | a model server on this machine (`http://127.0.0.1:8080/v1` for llama.cpp, then `http://127.0.0.1:11434/v1` for Ollama), else a labeled mock | the OpenAI-style server to stream from. When `LLM_MODEL` is not set and nothing answers here, the provider stops at start. With `LLM_MODEL` set, a wrong URL only shows at the first request |
| `LLM_MODEL` | the first model the server lists | the model name sent upstream |
| `LLM_API_KEY` | none | sent as a bearer token, only to `LLM_BASE_URL` |
| `LEASH_LLM=mock` | off | always use the labeled mock |
| `PROVIDER_SECRET` | from `.env.testnet.provider` | the provider's Stellar secret key. The file wins over the environment |
| `PORT`, `HOST` | `8787`, `127.0.0.1` | where agents connect. `HOST=0.0.0.0` lets agents on other machines reach it |
| `PRICE_PER_TOKEN` | `1000` base units (0.0001 USDC) | asked per output token. Base units (`2`) or USDC with a decimal point (`0.0000002`); above 0.01 USDC is refused at start |
| `MAX_INPUT_TOKENS` | `4000` | longer prompts are refused before the model runs ([Input tokens](#input-tokens)) |
| `INPUT_PRICE_PER_TOKEN` | `0` (free) | asked per input token, paid by a voucher before the model runs |

Read in `pickLlm` (`src/lib/llm.ts`) and `src/provider/server.ts`, which logs the price and the input policy it read at start. The provider also reads `deployments/testnet.json` for the channel code it accepts, the USDC contract and the RPC.

## Quick start (testnet, your own copy)

An agent pays you only if its owner approved your address in its channel-guard. The quickest way to see it all is your own copy, where you are both owner and provider.

1. **Deploy your copy.** `git clone https://github.com/ALFA117/leash-orbit-mou && cd leash-orbit-mou && ./scripts/run.sh`. The first run deploys the contracts and writes `.env.testnet.provider` with your provider's key (funded, with a USDC trustline), then starts the demo on port 8787: stop it with Ctrl-C. It needs the Stellar CLI, and Rust only if you build the contracts yourself (`LEASH_BUILD=1`); `run.sh` lists anything missing with the command that installs it.
2. **Choose the model.** `export LLM_BASE_URL=https://your-upstream.example/v1 LLM_MODEL=your-model LLM_API_KEY=...` and check it answers: `curl -s -H "Authorization: Bearer $LLM_API_KEY" $LLM_BASE_URL/models`. Or `export LEASH_LLM=mock` to try without a model.
3. **Start the provider.** `pnpm provider`. It prints `provider G... on ws://127.0.0.1:8787  model: ...`.
4. **Let Pepe pay you.** In a second terminal: `pnpm agent "What is a payment channel?"`. Pepe opens a channel to your provider through channel-guard and signs a voucher per batch; the provider prints `voucher +N tok  total ... USDC`.
5. **Cash out.** `curl -s http://127.0.0.1:8787/channels`, then `curl -s -X POST "http://127.0.0.1:8787/close?channel=C..."` with an `open` channel it lists.

To be paid by someone else's agent: create a testnet key with XLM and a USDC trustline, and ask that agent's owner to approve your address (`set_providers`; in this repo `pnpm approve-provider G...` or `pnpm run owner approve G...`). The agent then points at you: `PROVIDER_URL=wss://your-host PROVIDER_ADDRESS=G... pnpm agent "hi"`, or the same two variables with `pnpm gateway`. Without `PROVIDER_ADDRESS` both pay the provider named `provider` in `deployments/testnet.json`. An address the owner did not approve is refused on-chain (`#4104`). The demo page pays `provider` and `provider2`.

**What your provider announces.** Our servers add three headers to the WebSocket handshake: `x-leash-provider` (your address), `x-leash-price` and `x-leash-input-price` (base units per token). Pepe reads them before it locks a deposit, and stops if the address is not the one it was set to pay or a price is above its ceiling. They are only an early hint: Pepe never takes the address to pay from them, and still checks the price in `ready`. If a proxy drops them, everything works as without them, and a price that is too high is found only after the channel is open.

**How these steps were checked.** Steps 1 and 4 run in CI: [`fresh-deploy.yml`](../.github/workflows/fresh-deploy.yml) runs `./scripts/run.sh` on a clean runner with `LEASH_LLM=mock`, then `pnpm agent` against the provider inside the demo; its run on 2026-12-24 passed ([run 51669048046](https://github.com/ALFA117/leash-orbit-mou/actions/runs/51669048046)). Steps 2 to 5 were typed by hand on testnet on 2026-12-25 ([the live runs](evidence/testing/live.md)). Tests cover the rest: `test/llm.test.ts` (a local model found alone, the labeled mock, a wrong `LLM_BASE_URL` without `LLM_MODEL` is an error), `test/provider.test.ts` (the credit window, cashing with the last voucher, the watcher during a refund wait, channels refused) and `test/provider-server.test.ts` (only this machine may list or close channels).
