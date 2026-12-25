# Two runs at a market-like price (testnet, 2026-12-25 UTC)

| | First run | Second run |
|---|---:|---:|
| Tokens paid | 37,161 | 60,017 |
| Transactions | 2 | 2 |
| Fees over value | 10.92% | **3.37%** |
| Same answers with one x402 payment each, calculated | 18.76% | 18.70% |
| What the open created | 5 ledger entries, and rent for 3 older ones | 4 ledger entries |

Both runs are here because the difference matters: this account's first open cost 669,228 stroops and its second 322,356.

## Second run: 60,017 tokens, 2 transactions

Same model, price ($2 per million output tokens) and contracts as the first run below, with the same smart account and a new channel. Target: 60,000 tokens.

| | |
|---|---:|
| Open, 0.15 USDC deposit | [`cea717e2…`](https://stellar.expert/explorer/testnet/tx/cea717e2513c0cbcc289339b724f2e4028f22ee203940ef2cc4bf540d9e59bca), 322,356 stroops |
| Provider's close | [`4366c8f5…`](https://stellar.expert/explorer/testnet/tx/4366c8f5db07cdfa0e9599b99f7fe209f2517c36410a4c8399fccc7c715cb94c), 22,429 stroops |
| Answers completed without an error | 161: 113 ended on their own, 48 stopped at our 500-token limit |
| Requests that failed | none |
| Vouchers | 47,489 |
| Cashed by the provider | 0.120034 USDC (0.029966 went back to Pepe) |
| Fees, both transactions | 344,785 stroops, about $0.0040 |
| **Fees over value** | **3.37%** |
| One x402 payment for each completed answer, calculated | 1,913,968 stroops, 18.70% of the same value |

The channel cost 18% of what 161 separate x402 payments would have cost; those payments were not made. With these fees the break-even is 30 answers, and fees drop under 5% at 40,442 tokens. Under 1% is still only calculated ([COSTS.md](../../COSTS.md)).

The second run used newer code: the other changes of 25 December were merged in between ([CHANGELOG](../../../CHANGELOG.md)). The one that matters here is in the provider: when one check of the channel fails, it asks again before it cuts a paid answer. In the first run 3 answers were cut because the provider could not check the channel; the log does not keep the cause, but other requests in that run failed with 10 s RPC time-outs.

Log: [run-2.json](run-2.json). Saved close: [close-2.json](close-2.json).

```
pnpm verify-close 4366c8f5db07cdfa0e9599b99f7fe209f2517c36410a4c8399fccc7c715cb94c --open cea717e2513c0cbcc289339b724f2e4028f22ee203940ef2cc4bf540d9e59bca
pnpm verify-close --fixture docs/evidence/market-run/close-2.json   # offline
```

## First run: 37,161 tokens, 2 transactions

Pepe asked plain questions through the gateway and paid $2 per million output tokens (`PRICE_PER_TOKEN=20`) over one payment channel, checked by channel-guard v6. The provider cashed once. The model was Qwen2.5-1.5B-Instruct on the developer's laptop. The run used its own fresh deployment, not the one in `deployments/testnet.json`.

**It stopped early.** The target was 45,000 tokens. The public Soroban RPC began to time out (10 s), 5 answers in a row failed, and the script stopped asking and cashed what was paid. The second run above came after it, with a new channel.

| Step | Transaction | Time (UTC) | Fee charged (stroops) |
|---|---|---|---:|
| Open, 0.1 USDC deposit | [`7ca477a8…`](https://stellar.expert/explorer/testnet/tx/7ca477a8c68969924894893543b4390d579832b23caf5cb0036f69012bb18cbb) | 2026-12-25 16:56:09 | 669,228 |
| Provider's close | [`cb415159…`](https://stellar.expert/explorer/testnet/tx/cb415159e668d31315ff3585819ad06bda149ce7f47e6a78e6a4bbe47d2fd647) | 2026-12-25 17:23:59 | 22,418 |

There was no top-up and no third transaction: the script lists everything the two paying accounts sent during the run, and it is these two.

### Result

| | |
|---|---:|
| Answers completed without an error | 100 (36,842 tokens): 68 ended on their own, 32 stopped at our 500-token limit |
| Requests that failed | 6: 3 broke off and were paid for the 319 tokens that arrived, 3 paid nothing |
| Tokens paid | 37,161 |
| Vouchers | 29,682 |
| Cashed by the provider | 0.074322 USDC (0.025678 went back to Pepe) |
| Fees, both transactions | 691,646 stroops = 0.0691646 XLM, about $0.0081 |
| **Fees over value** | **10.92%** |
| One x402 payment for each of the 100 completed answers, calculated | 1,188,800 stroops, 18.76% of the same value |

The channel cost 58% of what 100 separate x402 payments would have cost. With these fees the break-even is 59 answers. Fees are Horizon `fee_charged`. The x402 figure uses the payment recorded in [COSTS.md](../../COSTS.md) (11,888 stroops); those 100 payments were not made. Dollars use the same XLM price as COSTS.md ($0.117294, 2026-12-24) and 1 USDC = $1.

**Why the share is above 5%.** COSTS.md calculated about 44,000 tokens for fees under 5%, from an open of 353,023 stroops. This open cost 669,228, of which 643,983 was rent. It created 5 ledger entries and extended 3 older ones. The second run's open created 4, extended none and paid 297,104 stroops of rent. The headline open of 24 December (`c42a14e8…`, 353,023) created 4, extended 3 and paid 327,765. At this run's fees, 5% needs 81,126 tokens, so the full 45,000 would not have reached it either.

### Check it

```
pnpm verify-close cb415159e668d31315ff3585819ad06bda149ce7f47e6a78e6a4bbe47d2fd647 --open 7ca477a8c68969924894893543b4390d579832b23caf5cb0036f69012bb18cbb
pnpm verify-close --fixture docs/evidence/market-run/close.json   # offline, from a saved copy
```

Both gave `27 of 27 checks passed` on 2026-12-25, with a note that this is another deployment of channel-guard. RPC keeps a transaction's events for about 7 days, so the live command will run fewer checks later; the offline one will not. The tool's token line uses the default price, so divide the 743,220 base units by 20 for this run.

- [run.json](run.json): settings, contracts, both transactions, every question and answer with its tokens, vouchers and payment, and the 6 failures. `summary.tokens` and `summary.vouchers` count completed answers only; `gateway` includes the failed ones that were partly paid.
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

That repeats the first run. For the second, stop the provider and the gateway, set `LEASH_DATA_DIR` to a new empty folder in every terminal, start both again with `DEPOSIT_USDC=0.15` on the gateway, and add `--tokens 60000` to the last command.

The first run took 28 minutes and the second 17, on a laptop that was busy with other work.

## Limits

- Testnet fees and rent, two runs, one laptop. Not a mainnet quote.
- We asked the questions ourselves, from a fixed list in the script. This is not customer demand.
- A paid token is 5 characters of the answer, which is how the provider and Pepe count. The model's own tokenizer gives 38,706 tokens for the 100 completed answers, against 36,842 paid.
- The chain proves the amount cashed and the signature on the last voucher. The token and voucher counts and the texts come from our own log.
- The answers come from a small model and contain mistakes. They are here as payment evidence only.
- $2 per million is a market-like price, not a claim that this model would sell at it.
