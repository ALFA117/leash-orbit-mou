# One run at a market-like price: 37,161 tokens, 2 transactions (testnet, 2026-12-25 UTC)

Pepe asked plain questions through the gateway and paid $2 per million output tokens (`PRICE_PER_TOKEN=20`) over one payment channel, checked by channel-guard v6. The provider cashed once. The model was Qwen2.5-1.5B-Instruct on the developer's laptop. The run used its own fresh deployment, not the one in `deployments/testnet.json`.

**It stopped early.** The target was 45,000 tokens. The public Soroban RPC began to time out (10 s), 5 answers in a row failed, and the script stopped asking and cashed what was paid. We did not run it again.

| Step | Transaction | Time (UTC) | Fee charged (stroops) |
|---|---|---|---:|
| Open, 0.1 USDC deposit | [`7ca477a8…`](https://stellar.expert/explorer/testnet/tx/7ca477a8c68969924894893543b4390d579832b23caf5cb0036f69012bb18cbb) | 2026-12-25 16:56:09 | 669,228 |
| Provider's close | [`cb415159…`](https://stellar.expert/explorer/testnet/tx/cb415159e668d31315ff3585819ad06bda149ce7f47e6a78e6a4bbe47d2fd647) | 2026-12-25 17:23:59 | 22,418 |

There was no top-up and no third transaction: the script lists everything the two paying accounts sent during the run, and it is these two.

## Result

| | |
|---|---:|
| Whole answers | 100 (36,842 tokens) |
| Answers that failed | 6: 3 were cut off and paid for the 319 tokens that arrived, 3 paid nothing |
| Tokens paid | 37,161 |
| Vouchers | 29,682 |
| Cashed by the provider | 0.074322 USDC (0.025678 went back to Pepe) |
| Fees, both transactions | 691,646 stroops = 0.0691646 XLM, about $0.0081 |
| **Fees over value** | **10.92%** |
| One x402 payment for each of the 100 whole answers, calculated | 1,188,800 stroops, 18.76% of the same value |

The channel cost 58% of what 100 separate x402 payments would have cost. With these fees the break-even is 59 answers. Fees are Horizon `fee_charged`. The x402 figure uses the payment recorded in [COSTS.md](../../COSTS.md) (11,888 stroops); those 100 payments were not made. Dollars use the same XLM price as COSTS.md ($0.117294, 2026-12-24) and 1 USDC = $1.

**Why the share is above 5%.** COSTS.md calculated about 44,000 tokens for fees under 5%, from an open of 353,023 stroops. This open cost 669,228, of which 643,983 was rent. It was the first open of a new account: it created 5 ledger entries (the other open created 4) and extended 3. At this run's fees, 5% needs 81,126 tokens, so the full 45,000 would not have reached it either.

## Check it

```
pnpm verify-close cb415159e668d31315ff3585819ad06bda149ce7f47e6a78e6a4bbe47d2fd647 --open 7ca477a8c68969924894893543b4390d579832b23caf5cb0036f69012bb18cbb
pnpm verify-close --fixture docs/evidence/market-run/close.json   # offline, from a saved copy
```

Both gave `27 of 27 checks passed` on 2026-12-25, with a note that this is another deployment of channel-guard. RPC keeps a transaction's events for about 7 days, so the live command will run fewer checks later; the offline one will not. The tool's token line uses the default price, so divide the 743,220 base units by 20 for this run.

- [run.json](run.json): settings, contracts, both transactions, every question and answer with its tokens, vouchers and payment, and the 6 failures. `summary.tokens` and `summary.vouchers` count whole answers only; `gateway` includes the cut-off ones.
- [close.json](close.json): what `verify-close` read from testnet.
- [test/market-run.test.ts](../../../test/market-run.test.ts) checks that the log adds up to the amount cashed.

## Repeat it

Use a separate clone: the deploy replaces `deployments/testnet.json` and writes new keys. Start `pnpm llm` first. The last three commands need their own terminals and the same `LEASH_DATA_DIR`.

```
export LEASH_ID_PREFIX=market XDG_CONFIG_HOME=$PWD/data-tmp/xdg LEASH_DATA_DIR=$PWD/data-tmp/d
mkdir -p $XDG_CONFIG_HOME $LEASH_DATA_DIR
pnpm install --frozen-lockfile && ./scripts/deploy-testnet.sh
PRICE_PER_TOKEN=20 PORT=8797 pnpm provider
MAX_PRICE_PER_TOKEN=20 DEPOSIT_USDC=0.1 PORT=8797 GATEWAY_PORT=8798 pnpm gateway
pnpm exec tsx scripts/market-run.ts --provider http://127.0.0.1:8797 --gateway http://127.0.0.1:8798 --tokenizer http://127.0.0.1:8080/tokenize
```

This run took 28 minutes on a laptop that was busy with other work.

## Limits

- Testnet fees and rent, one run, one laptop. Not a mainnet quote.
- We asked the questions ourselves, from a fixed list in the script. This is not customer demand.
- A paid token is 5 characters of the answer, which is how the provider and Pepe count. The model's own tokenizer gives 38,706 tokens for the 100 whole answers, against 36,842 paid.
- The chain proves the amount cashed and the signature on the last voucher. The token and voucher counts and the texts come from our own log.
- The answers come from a small model and contain mistakes. They are here as payment evidence only.
- $2 per million is a market-like price, not a claim that this model would sell at it.
