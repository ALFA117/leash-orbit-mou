# The v6 run: two answers, 231 vouchers, one cash-out (testnet, 2026-12-24 UTC)

Pepe asked two questions through the local demo. Qwen2.5-1.5B-Instruct answered on this machine, and Pepe paid per token over one payment channel, checked by channel-guard v6. Two transactions are on testnet:

| Step | Transaction | Time (UTC) |
|---|---|---|
| Open a 0.5 USDC channel to Provider A, through channel-guard | [`c42a14e8…`](https://stellar.expert/explorer/testnet/tx/c42a14e89cd593e074df2daf5ed638ac9e56cf21692cb31e47bdbbe53552d54c) | 2026-12-24 20:17:49 |
| Provider A cashes the last voucher; the rest goes back to Pepe | [`7c27ec1b…`](https://stellar.expert/explorer/testnet/tx/7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020) | 2026-12-24 20:18:14 |

The channel is `CDP66VWDSOW4TFYMYRFVWP7WLYI46YNSAOWJW4YSY3HCGKSKCK5QX7RG`.

## Check it from the chain

The provider cashes a channel with `close(amount, sig)`. Both arguments are the last voucher Pepe signed, so the last voucher is public. Run:

```
pnpm verify-close 7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020
```

It reads Horizon and Soroban RPC (testnet), signs nothing and needs no keys. It finds the open in `web/proof.json`; `--open <hash>` names it instead. Without network, `pnpm verify-close --fixture test/fixtures/v6-close.json` runs the same checks on a saved copy of what it read. It checks:

- the close's envelope hashes to `7c27ec1b…`, the transaction succeeded, and it calls `close(308000, ed094f50…7404)` on the channel;
- the voucher key `fc24997bd8b82e30fa176f284e7c5a67015c0987b8a58c320c6c55304cabccc5` is the same in five places on the chain: the channel's storage (the key `close` checks), the open's `commitment_key` argument, the channel's `open` event, channel-guard's record of the channel, and the key channel-guard pins now for Pepe's agent rule;
- the factory, Pepe's account and the open's salt give exactly this channel address, and the channel runs the payment channel code (wasm `0fe19fca…4f45`);
- the commitment bytes rebuilt locally (`commitmentBytes` in [src/lib/channel.ts](../../../src/lib/channel.ts), the XDR of `Commitment {amount, channel, domain: "chancmmt", network}` in [contracts/channel](../../../contracts/channel/src/lib.rs)) are the bytes the channel's own `prepare_commitment(308000)` returns;
- the signature is a valid ed25519 signature by that key over those bytes, with the host's strict rules (`verifyVoucher`);
- the close was sent by the channel's recipient (Provider A, `GDMBJK5K…`), the provider received 308,000 base units (0.0308 USDC), Pepe's account got 0.4692 USDC back, and 0.0308 + 0.4692 is the 0.5 USDC deposit;
- the last cumulative amount in [vouchers.json](vouchers.json) is the amount the close cashed.

Amounts are in USDC base units (7 decimals). 308,000 base units at the run's price of 1,000 base units (0.0001 USDC) per token pay for 308 tokens. The price is set off-chain (`PRICE_PER_TOKEN`), so the token count is the amount divided by the price, not a number the chain stores.

On 2026-12-24 the live run gave `28 of 28 checks passed (testnet)`. `pnpm verify-live` runs the same checks, so CI keeps them true.

## The voucher log

| File | What it is | SHA-256 |
|---|---|---|
| `ask1.sse` | the first answer, raw | `ba4d31ef0e23a52dd0c1d78c9dd7c2aa7c6a03d8bff8c5103672d048fe737d37` |
| `ask2.sse` | the second answer, raw | `ce54ec29d748ced307453cda0c69db5bfd871ccc59490cc5936b504433b4be83` |
| `vouchers.json` | both, parsed: one entry per voucher | |

**How it was captured.** Each `.sse` file is the server-sent-event stream of the demo's `GET /api/ask` route ([src/demo/app.ts](../../../src/demo/app.ts)), saved to a file, one file per answer. They are copied here unchanged. The stream has four kinds of event: `info` (the channel open, in the first file), `text` (the answer, piece by piece), `voucher` (after each voucher Pepe signs and sends) and `done` (the full answer and totals). The stream does not repeat the question, so the prompts are not recorded. The files are self-recorded: nobody but us saw them being written.

**What a voucher entry holds.** `amount` is the cumulative total on the channel after this voucher, in base units. `tokens` is the number of tokens it adds. `signMs` is the time Pepe took to sign it (`performance.now()` around the signature, in Pepe's process). `price` is the price per token. `text` is what the provider streamed since the previous voucher, which this voucher pays for. The demo does not put signatures in the stream, so the log has none. Only the last signature is public, as the close's argument above.

`vouchers.json` is `parseAskStreams` ([scripts/verify-close-lib.ts](../../../scripts/verify-close-lib.ts)) run on the two files. [test/verify-close.test.ts](../../../test/verify-close.test.ts) parses them again and checks:

- 231 vouchers (76 in the first answer, 155 in the second) and 308 tokens (97 and 211), the same totals the `done` events report;
- every amount is the tokens so far times 1,000 base units, so it only goes up;
- the last amount is 308,000, the amount the close cashed;
- the average signing time is 0.57 ms, as in `web/proof.json`.

The `done` events also carry `reportedOutputTokens`, the model server's own count: 96 and 213. Pepe counts tokens from the text it receives, and pays by its own count.

**What the chain proves, and what it does not.** The chain proves that Pepe's pinned voucher key signed a voucher for 308,000 base units on this channel, that the provider cashed exactly that, and that the rest went back to Pepe. It cannot prove the 230 vouchers before the last one, the token counts or the signing times. Those come from our own capture. They are consistent with the chain: the log ends where the close starts.

## The model

The provider answered with Qwen2.5-1.5B-Instruct, Q4_K_M, in llama-server on this machine (`pnpm llm`, which runs `llama-server -hf Qwen/Qwen2.5-1.5B-Instruct-GGUF:Q4_K_M`). The `done` events name it as `Qwen2.5-1.5B-Instruct`: the provider sends the name of the model its model server lists, without the path and the `.gguf` or `-GGUF:…` ending. With no model server, the labelled mock would be named `mock (no model running)`.

| | |
|---|---|
| File | `qwen2.5-1.5b-instruct-q4_k_m.gguf` |
| Size | 1,117,320,736 bytes |
| SHA-256 | `6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e` |
| Hugging Face revision | `91cad51170dc346986eccefdc2dd33a9da36ead9` of `Qwen/Qwen2.5-1.5B-Instruct-GGUF` |

The file is the one llama-server downloaded into `~/.cache/huggingface/hub`. It is the only Qwen model file on the machine that ran the demo. We hashed it with `shasum -a 256` on 2026-12-24. Hugging Face lists the same size and SHA-256 for this file at that revision: `curl -s https://huggingface.co/api/models/Qwen/Qwen2.5-1.5B-Instruct-GGUF/tree/91cad51170dc346986eccefdc2dd33a9da36ead9`. The hash says which file it is. It does not prove that this file wrote these two answers: the llama-server log of the run was not saved.
