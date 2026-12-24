# Sell an AI model per token

A guide for providers: put our provider in front of any model server that speaks the OpenAI-style `/chat/completions` API, and get paid in USDC for every output token, while it streams. Testnet only, not audited.

## What you get

- **Paid per token, while you stream.** The agent signs a voucher for every batch of tokens it receives, off-chain. Your provider checks each voucher locally (ed25519, no blockchain call) and keeps only the best one.
- **No accounts.** No sign-up, no card details, no invoices. The agent locks USDC in a one-way payment channel to your address before it asks anything, and your provider checks that channel on-chain before it serves: the known channel code, paying you, in USDC, not closing, and a refund wait of at least 6 ledgers (`refusal` and `MIN_REFUND_WAIT` in `src/provider/provider.ts`).
- **You cash out when you want.** One transaction with the best voucher pays you everything it covers, and sends the rest of the deposit back to the agent. A close by the provider was simulated at 29,147 stroops (about 0.003 XLM) in [COSTS.md](COSTS.md). On testnet our provider cashed 0.0031 USDC for 31 tokens this way ([`1ef18c39…`](https://stellar.expert/explorer/testnet/tx/1ef18c39c38ffb09a3f2c736e5f56444952d49c4f0feef8c7edcf5d64f8cdf32)).

## What you risk

- **About 32 unpaid tokens per channel.** The provider streams at most `CREDIT_TOKENS = 32` tokens ahead of payment (`src/provider/provider.ts`), then waits up to 5 seconds for a voucher and ends the answer if none arrives. The window belongs to the channel, not to the request, so hanging up and coming back does not refill it. At the list price that is 0.0032 USDC. One exception: a single batch from the model that is bigger than the whole window is still sent, but only once everything before it is paid.
- **Only output tokens are billed.** The price is `LIST_PRICE`, 0.0001 USDC per output token (`src/lib/protocol.ts`), which is 100 USDC per million output tokens. The prompt is not billed, and a conversation can be up to 20,000 characters through the gateway. Compare this with what your upstream charges you.
- **Tokens are estimated.** Both sides count 5 characters as one token, from the exact text delivered, so they always agree. Your upstream's own count can differ.
- **The price is fixed in code.** `PRICE_PER_TOKEN = LIST_PRICE` in `src/provider/provider.ts`. Pepe refuses a provider that asks more than its own maximum, which is also `LIST_PRICE` by default.
- **Stay online during a close.** If the agent starts a close alone, you have its refund wait (Pepe uses 12 ledgers, about a minute) to cash your best voucher. After that the agent can take the whole balance back.

## How to cash, and when

- **Any time:** from the provider's own machine, `curl -s http://127.0.0.1:8787/channels` lists each channel with what was paid and deposited, and `curl -s -X POST "http://127.0.0.1:8787/close?channel=C..."` cashes the best voucher on-chain and prints the transaction. It closes the channel, so it serves nothing more, and the agent opens a new one next time. Only this machine may call these two routes (`src/provider/listen.ts`).
- **Automatically, when the agent closes:** the watcher reads every channel it holds a voucher for every 5 seconds. When it sees the agent's `close_start`, it cashes the best voucher before the wait ends (`watch` and `shouldCash` in `src/provider/provider.ts`).
- **Keep the voucher file.** The best vouchers are saved in `data/provider-vouchers*.json` (or `$LEASH_DATA_DIR`). If it is lost, Pepe sends its best voucher again at the start of every request.

You pay the close fee in XLM from the provider's account, which also needs a USDC trustline to receive the payout.

## Configuration

| Variable | Default | What it does |
|---|---|---|
| `LLM_BASE_URL` | a model server on this machine (`http://127.0.0.1:8080/v1` for llama.cpp, then `http://127.0.0.1:11434/v1` for Ollama), else a labeled mock | the OpenAI-style server to stream from. When set and nothing answers there, the provider stops at start instead of falling back to the mock |
| `LLM_MODEL` | the first model the server lists | the model name sent upstream |
| `LLM_API_KEY` | none | sent as a bearer token, only to `LLM_BASE_URL` |
| `LEASH_LLM=mock` | off | always use the labeled mock |
| `PROVIDER_SECRET` | from `.env.testnet.provider` | the provider's Stellar secret key. The file wins over the environment |
| `PORT`, `HOST` | `8787`, `127.0.0.1` | where agents connect. Use `HOST=0.0.0.0` so agents on other machines can reach it |

The variables are read in `pickLlm` (`src/lib/llm.ts`) and `src/provider/server.ts`. The provider also reads `deployments/testnet.json`, for the channel code it accepts, the USDC contract and the RPC.

## Quick start (testnet, your own copy)

An agent pays you only if its owner approved your address in its channel-guard. The quickest way to see it all is your own copy, where you are the owner and the provider.

1. **Deploy your copy.** `git clone https://github.com/ALFA117/leash-orbit-mou && cd leash-orbit-mou && ./scripts/run.sh`. The first run deploys the contracts and writes `.env.testnet.provider` with your provider's key (funded, with a USDC trustline). It then starts the demo on port 8787: stop it with Ctrl-C. The first run needs the Stellar CLI and Rust; `run.sh` lists anything missing with the command that installs it.
2. **Choose the model.** `export LLM_BASE_URL=https://your-upstream.example/v1 LLM_MODEL=your-model LLM_API_KEY=...`, or `export LEASH_LLM=mock` to try without a model.
3. **Start the provider.** `pnpm provider`. It prints `provider G... on ws://127.0.0.1:8787  model: ...`.
4. **Let Pepe pay you.** In a second terminal: `pnpm agent "What is a payment channel?"`. Pepe opens a channel to your provider through channel-guard and signs a voucher per batch; the provider prints `voucher +N tok  total ... USDC`.
5. **Cash out.** `curl -s http://127.0.0.1:8787/channels`, then `curl -s -X POST "http://127.0.0.1:8787/close?channel=C..."` with the channel it lists.

To be paid by someone else's agent instead: create a testnet key with XLM and a USDC trustline, and ask that agent's owner to add your address (`set_providers`; in this repo `pnpm approve-provider G...` or `pnpm run owner approve G...`). Today Pepe's CLI and gateway pay the provider named `provider` in `deployments/testnet.json`, and the demo page also pays `provider2`.

**How these steps were checked.** We did not run this exact sequence for this page. Each command and output line above was read from the code, and these tests cover the behaviour: `test/llm.test.ts` (a local model found alone, the labeled mock, a wrong `LLM_BASE_URL` is an error), `test/provider.test.ts` (the credit window, cashing with the last voucher, the watcher during a refund wait, channels refused) and `test/provider-server.test.ts` (only this machine may list or close channels). The same `Provider` class runs inside `pnpm demo`, which made the recorded testnet runs.
