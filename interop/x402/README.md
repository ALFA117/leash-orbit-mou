# x402 on Stellar testnet: a seller, a facilitator, a G payer and a leashed payer

**Stellar testnet only. Test money, test data.** Every hash below came from a run of
these scripts and was checked on Horizon testnet (`successful: true`). The full
record, public data only, is in [`result-testnet.json`](result-testnet.json).
Settlement hashes in it were looked up on Horizon by the script that recorded them;
setup hashes (friendbot, trustlines, DEX swap) are the hashes returned on submit,
and were checked on Horizon by hand.

This package shows where Leash Orbit Mou fits with [x402](https://www.x402.org):
an agent wallet that pays for HTTP resources, under a daily budget, and only to
merchants its owner approved. The plumbing works today with a plain G account.
A leashed smart account (Pepe) is refused today, on purpose, by channel-guard v5.
The next guard version (v6) adds approved merchants. Running it against v6 needs
one leash file and no code change.

## What is in here

| Piece | File | What it does |
|---|---|---|
| Seller | `src/seller.ts` | Express on `127.0.0.1:9142`, paid route `GET /x402/summary`, 0.01 USDC on `stellar:testnet`, `payTo` a fresh merchant G account with a USDC trustline, guarded by `@x402/express` |
| Local facilitator | `src/local-facilitator.ts` | **local facilitator**, a fallback that is never the default: the official `@x402/stellar` exact facilitator scheme with its own fresh funded G key, `/supported`, `/verify`, `/settle` on `127.0.0.1:9143`, `maxTransactionFeeStroops` set by `X402_MAX_FEE_STROOPS` (default 50000), also in `pnpm pay-g` and `pnpm pay-leashed`, which start it in-process |
| G payer (gate A) | `src/pay-g.ts` | A fresh G account pays through `@x402/fetch`. Tries the public facilitator first. If that fails, prints its exact error and pays through the local facilitator. Checks the result on Horizon |
| Leashed payer | `src/leashed.ts`, `src/pay-leashed.ts` | A `ClientStellarSigner` whose `address` is a smart account (C...). Its `authorizeEntry` signs with `smartAccountSigner` from `../../src/lib/soroban.ts` |
| Leash files | `leash/*.json` | Which smart account pays: account, rule id, guard, verifier, agent key file, expected outcome |

Versions (checked 2026-12-21): `@x402/core`, `@x402/fetch`, `@x402/express` and
`@x402/stellar` 2.34.0 (published on npm on 2026-12-10), `@stellar/stellar-sdk`
17.4.0 (inside the range `@x402/stellar` depends on, `^17.4.0`; it is a regular
dependency, not a peer, and only one copy is installed here), Express 5.

## Run it

```bash
pnpm install --frozen-lockfile    # 1. at the repo root: the leashed signer imports ../../src/lib/soroban.ts,
                                  #    which needs the repo's own copy of @stellar/stellar-sdk
cd interop/x402
pnpm install --frozen-lockfile    # 2. this package; its own pnpm-workspace.yaml makes it a workspace of its own
# or, from anywhere: pnpm install --ignore-workspace --frozen-lockfile --allow-build esbuild
# (--ignore-workspace also skips this package's allowBuilds, so pnpm 12 needs --allow-build)
pnpm check                        # typecheck + tests (the live tests only simulate; X402_OFFLINE=1 skips them)
pnpm pay-g                        # gate A: fresh G account, public facilitator, local as fallback
pnpm pay-leashed                  # public Pepe (v5) tries to pay: refused by channel-guard, #4110
```

Without step 1, `pnpm check` stops with `TS2307: Cannot find module '@stellar/stellar-sdk'`
in `../../src/lib/soroban.ts`.

CI (`.github/workflows/ci.yml`) runs this package twice. The `interop` job runs `pnpm typecheck` and
`pnpm test` with `X402_OFFLINE=1`, and it can fail the run. The `x402-live` job runs `pnpm test` with the
4 live tests, which only simulate on testnet. It needs the network, so its result is shown but does not
fail the run.

**Run records.** `pnpm pay-g` and `pnpm pay-leashed` write what happened to
`data/result-testnet.json` (gitignored), so a run in a fresh clone never rewrites the
committed evidence. `X402_RECORD=1` updates the committed `result-testnet.json`
instead; `X402_RESULT_FILE=<path>` picks any other file. The live tests read the
gate A merchant from the committed file.

Other knobs: `X402_MAX_FEE_STROOPS` (the local facilitator's fee ceiling, default
50000), `X402_SELLER_PORT` and `X402_FACILITATOR_PORT` (9142 and 9143, always within
9100-9199), `X402_RPC_URL`, `X402_HORIZON_URL`, `X402_DATA_DIR`.

Other commands: `pnpm setup` (fresh identities: friendbot, USDC trustline, a swap of
5 testnet XLM for testnet USDC on the DEX), `pnpm seller`, `pnpm facilitator`.
`X402_FACILITATOR=local` makes the seller use the local facilitator. Any other
URL works too. The public one, `https://www.x402.org/facilitator`, is the default.

The keys are fresh (`Keypair.random()`) and stay in `data/keys.json`, which git
ignores. The scripts print only the first 4 and last 2 characters of a secret.
Servers listen only on 127.0.0.1, on ports 9100 to 9199.

## Gate A: a real settlement (G account)

| Date (UTC) | Facilitator | Transaction | `fee_charged` |
|---|---|---|---|
| 2026-12-20 03:58:16 | public facilitator (x402.org) | [`1fa58d37…5d64`](https://stellar.expert/explorer/testnet/tx/1fa58d37d600f00590be904348c253a3b1d2ad58eb7bb0a1ce45f7e6e3eb5d64) | 11834 stroops |
| 2026-12-20 03:58:31 | local facilitator | [`64645e9b…b35f`](https://stellar.expert/explorer/testnet/tx/64645e9be23d8a14c9305ca7e4ada2c2914e2b33cb0febdcb5c896cfeb9fb35f) | 11734 stroops |
| 2026-12-22 04:28:07 | public facilitator (x402.org) | [`877e15fc…1251`](https://stellar.expert/explorer/testnet/tx/877e15fc64bfba506fd8e918e126fcb35bb0b212e4d04814afe31ea0b4a01251) | 11888 stroops |

The public facilitator settled every time we tried it. The local run on 12-20
was made with `X402_FACILITATOR=local` to show that the fallback works too.
Each payment moved 0.01 testnet USDC (100000 base units) from
`GAWNAL7L…6HQ` to the merchant `GBTO6E3J…BRRK`. The seller answered HTTP 402
without payment and HTTP 200 with the summary after payment.

**Fees.** The facilitator pays the network fee, not the payer: `fee_charged` was
11734 to 11888 stroops (about 0.0012 XLM). The `@x402/stellar` 2.34.0 facilitator
refuses a payment if its simulated resource fee plus its inclusion fee (100
stroops) is above `maxTransactionFeeStroops`, 50000 by default. Our local
facilitator uses that default unless `X402_MAX_FEE_STROOPS` is set. The public facilitator does not publish its own
setting. A G-account transfer stays at about a quarter of that ceiling.

## The leashed payer: refused today by channel-guard v5

`pnpm pay-leashed` makes public Pepe pay this seller. Public Pepe
(`CAUV3XJB…SJX4`, rule 1, `deployments/public-pepe.v5.json`) is a smart account
whose agent key is published on purpose. Result of the 2026-12-22 04:24 UTC run:

1. **x402 flow** (`@x402/fetch` with the leashed signer). The client stops before
   it sends anything: `@x402/stellar` simulates the signed transfer again and gets
   `HostError: Error(Auth, InvalidAction)`.
2. **The same signed transfer sent to `/verify`.** Verify only simulates; nothing
   is submitted. Both facilitators answer the same:
   `{"isValid":false,"invalidReason":"invalid_exact_stellar_payload_simulation_failed","payer":"CAUV3XJB…SJX4"}`
   (public facilitator and local facilitator).
3. **Who refused.** An RPC `simulateTransaction` of that transaction in enforcing
   mode runs the account's `__check_auth` and its policies. The innermost contract
   error is **`#4110 UnexpectedTransfer` raised by channel-guard
   `CCRPOTAZ…TGZG`**. The account then passes it on as `#4110`, and the host
   reports `Error(Auth, InvalidAction)`.

**Why.** On v5 the agent rule may move money only into payment channels the
guard approved. A plain `token.transfer(pepe, merchant, amount)` is not a channel
deposit, so the guard refuses it. That is the whole point of the leash: a stolen
or confused agent key cannot pay anyone directly.

**Proof that it is the guard and not a signing error** (`test/leashed-guard.live.test.ts`,
simulations only):

- the transfer signed with the right agent key on rule 1 fails with contract
  error 4110 from channel-guard's address;
- the same transfer signed with a random key fails in the account (`#3016 UnauthorizedSigner`),
  and channel-guard is never reached;
- the right key on the owner's rule 0 fails in the account (`#3002 UnvalidatedContext`), and
  channel-guard is never reached;
- the client path: the test records the exact transaction the `@x402/stellar` client
  builds and re-simulates in step 1 (it carries the smart account's signed
  AuthPayload) and simulates it in enforcing mode. It also fails with 4110 from
  channel-guard, so the client stops because of the guard, not because of a
  signing bug in the x402 client path.

OpenZeppelin smart accounts check signatures before they call policies, so a guard error
means the signature and the AuthPayload (context rule ids, External signer with
the verifier, digest) were accepted. An offline test also rebuilds the digest and
checks the ed25519 signature byte for byte.

**Fee of the C-account payment: not measurable on v5.** The enforcing simulation
fails, so there is no resource fee to compare with the 50000-stroop ceiling.
A recording-mode simulation would not run `__check_auth`, so its fee would be
too low to mean anything. On v6 `pnpm pay-leashed` prints and records the resource
fee + 100 stroops next to the ceiling.

## What v6 changes, and how to run it

channel-guard v6 (on testnet since 2026-12-22, deployments/testnet.json) adds direct payments to
owner-approved merchants, under the same daily budget: `GuardParams` gains
`merchants: Vec<Address>` and `max_payment: i128`, with new errors `4116
MerchantNotApproved` and `4117 PaymentTooLarge`. Nothing in this package depends
on v6. The three v6 cases are in `leash/v6-approved.json`, `leash/v6-stranger.json` and
`leash/v6-too-large.json`; the approved case settled through the public facilitator in
[`709ead3d…`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e).
To run against another v6 deployment, write one leash file per case and pass it:

```json
{
  "label": "Pepe on channel-guard v6: approved merchant (Stellar testnet)",
  "account": "C... (the v6 smart account)",
  "ruleId": 1,
  "guard": "C... (channel-guard v6)",
  "verifier": "C... (Ed25519 verifier)",
  "agentKeyFile": "../../../deployments/<v6 deployment>.json",
  "merchant": "G... (the merchant the v6 guard approved, with a USDC trustline)",
  "price": "100000",
  "expect": { "outcome": "settled" }
}
```

```bash
pnpm pay-leashed leash/v6-approved.json     # or X402_LEASH=leash/v6-approved.json
```

`merchant` is required when `expect.outcome` is `"settled"`: without it the script would
pay this machine's fresh merchant from `data/keys.json`, which differs on every
machine and is not the one the guard approved. The merchant of the runs above is
`GBTO6E3JVAR3CW6ZAZJTHRILF66WTCNAM3ZUE34YYJIULRVQYZ2NBRRK` (it only receives funds,
so no key is needed to name it). For refusals the default merchant is fine.

`agentKeyFile` is relative to the leash file. It can be a JSON file with
`agentSecretHex` (like `deployments/public-pepe.json`) or `KEY=value` lines with
`AGENT_SECRET_HEX`. Keep a secret key file under `data/` or in a `.env.*` file;
only a key that is published on purpose belongs in git.

| v6 case | Leash file | `expect` |
|---|---|---|
| approved merchant, within `max_payment` and budget | `merchant` approved, `price` ≤ `max_payment` | `{"outcome":"settled"}` (confirmed on Horizon) |
| merchant not approved | `merchant` a stranger G with a USDC trustline | `{"outcome":"refused","code":4116,"name":"MerchantNotApproved"}` |
| over `max_payment` | `price` above `max_payment` | `{"outcome":"refused","code":4117,"name":"PaymentTooLarge"}` |
| daily budget used up | budget nearly spent before the run | `{"outcome":"refused","code":4105,"name":"BudgetExceeded"}` |
| frozen by the owner | rule frozen before the run | `{"outcome":"refused","code":4114,"name":"Frozen"}` |

The script exits with code 1 when the result does not match `expect`, and
records each run under `leashed_<leash file name>` (in `data/result-testnet.json`, or in
the committed `result-testnet.json` with `X402_RECORD=1`). The fee check compares the
resource fee + 100 stroops with the local facilitator's ceiling, `X402_MAX_FEE_STROOPS`;
the in-process local facilitator uses the same value.

**For v6 to settle over x402, the guard must not publish an event on a direct
payment.** The `@x402/stellar` 2.34.0 facilitator refuses a payment whose
simulation emits any contract event other than the token's `transfer`
(`invalid_exact_stellar_payload_event_not_transfer`). v5 publishes
`ChannelApproved` and `TopUpApproved` events for channel deposits. A v6
`PaymentApproved`-style event would make every x402 payment from a leashed
account fail at verify. The total fee (resource fee + 100) must also stay under
the facilitator's ceiling. `__check_auth`, the verifier and the guard all add
resource fees.

## Limits

- Testnet only. The USDC is Circle's testnet USDC
  (`USDC:GBBD47IF…LFLA5`, SAC `CBIELTK6…DAMA`), bought on the testnet DEX with
  friendbot XLM.
- The public facilitator at x402.org is a test service. It can change its fee
  ceiling, its rules or its uptime at any time. The local facilitator exists for
  that case and is always labeled "local facilitator".
- In the leashed run, step 2 sends the facilitators a transaction this package
  built (`signedTransfer` in `src/leashed.ts`), because the x402 client stops at
  step 1. It has the same shape as the client's payload: one `invokeHostFunction`
  calling `transfer(from, payTo, amount)` on the asset, with the signed auth entry.
  The facilitators answer only `simulation_failed`, without a code; the code comes
  from the enforcing simulation (step 3), and a live test checks the client's own
  transaction the same way.
- Two copies of `@stellar/stellar-sdk` are used: this package's and the repo's.
  Only base64 XDR crosses between them, because `instanceof` checks fail across copies.
