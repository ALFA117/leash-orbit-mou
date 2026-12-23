# channel-guard on a Smart Account Kit wallet

This package shows that channel-guard can leash a **standard OpenZeppelin `stellar-accounts` v0.8.0 smart account** created with [Smart Account Kit](https://github.com/stellar/smart-account-kit) 0.11.1. The wallet runs the canonical account WASM that SAK wallets use. channel-guard goes in through the account's ordinary `add_context_rule`, and no account code is custom.

> Testnet only. channel-guard is not audited. Every key in the demo is created fresh for the run.

## channel-guard v6 (Stellar testnet, 2026-12-23 03:49-03:51 UTC)

`pnpm run demo -- --target targets/v6.json` ran against the live channel-guard v6 [`CAFFXWGE…GY3X`](https://stellar.expert/explorer/testnet/contract/CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X) and the v6 channel factory `CABBADEK…ZWP6` from [`deployments/testnet.json`](../../deployments/testnet.json). Everything is in [`result-testnet.v6.json`](result-testnet.v6.json): 11 transactions, each one successful on Horizon, and four simulated refusals. The wallet [`CCBPWFQP…BJMH4`](https://stellar.expert/explorer/testnet/contract/CCBPWFQPXSQT5GWOUXXSUA26WTJK2KEJG5ZQTUKWN5UJFXAZIN4BJMH4) runs the canonical OZ v0.8.0 WASM `c514d35e…`, and the guard's WASM is `34140a6b…`, the hash in the root README. The rule's `GuardParams` list two merchants (a fresh one made by the run, then the deployment's `GBTO6E3J…`) with `max_payment` 0.1 USDC, as in the deployment.

| Step | Who signs | Result |
|---|---|---|
| Deploy the wallet, send it 1 USDC | fee payer | [`bd4f5861…`](https://stellar.expert/explorer/testnet/tx/bd4f58617495ca4ea130ed12a1b0ac21e3569136a2e3d8540880830977506e0b), [`7159c172…`](https://stellar.expert/explorer/testnet/tx/7159c172b04f280d2c3c7be4a8942a97f477ed18d9087df81439d629fa6c61f8) |
| `kit.rules.add(Default, "agent", [agent key], {channel-guard v6: GuardParams})` | owner (rule 0) | [`0e49cf56…`](https://stellar.expert/explorer/testnet/tx/0e49cf56729582cfb2e7d26d731c96a93e92eab7fdd8c1f52feeeb7e7303329e), rule 1 |
| `factory.open`: a 0.1 USDC channel to the approved provider | agent (rule 1 only) | [`e2d1a664…`](https://stellar.expert/explorer/testnet/tx/e2d1a6643e8dcdb9d1a26535e6e2c9a0f1279dc82bbbd4c69f548e5ea993a50c). `spent_today` = 0.1 USDC |
| `usdc.transfer(wallet → merchant, 0.01 USDC)`, a direct payment within `max_payment` | agent (rule 1 only) | **allowed and sent**: [`0d23401d…`](https://stellar.expert/explorer/testnet/tx/0d23401d6a3f14dbf562b2fff8cccbf2e518e1cae5027ff0a94d139c143a6e1f). The merchant holds 0.01 USDC, `spent_today` = 0.11 USDC |
| `usdc.transfer(wallet → a stranger)` and `(wallet → the provider)` | agent, **simulated only** | refused with channel-guard **#4116 MerchantNotApproved** (both) |
| `usdc.transfer(wallet → merchant, max_payment + 1)` | agent, **simulated only** | refused with **#4117 PaymentTooLarge** |
| `factory.open(to = stranger)` | agent, **simulated only** | refused with **#4104 ProviderNotApproved** |
| `close_start`, then `refund` after 12 ledgers | agent (rule 1 only) | [`d932c612…`](https://stellar.expert/explorer/testnet/tx/d932c61273c9dfe70f1784346e3d0d4c5af255c80eea2a3dde9f37e87a2a48df), [`99858c28…`](https://stellar.expert/explorer/testnet/tx/99858c286aaf5b77fcfc446f8ea05e24f2935ba566ba6f754ae362ea25216f92). The wallet is back at 0.99 USDC (1 minus the payment) |

Afterwards `pnpm run recover -- <run file> --sweep` emptied the wallet ([`338e0c9e…`](https://stellar.expert/explorer/testnet/tx/338e0c9e13ba89668b90e973de462646229fcdc4800b12268269c0b95294bf67)) and sold the fee payer's and the merchant's USDC back to XLM ([`d949253c…`](https://stellar.expert/explorer/testnet/tx/d949253c073c3f2b13c918e2766df49e2df5efb203f59ab2698f1962b1c19669), [`44d81234…`](https://stellar.expert/explorer/testnet/tx/44d81234905ed772e5742184fad62e4ae3cd926da480e4dc1a329978030243c1)). The run's other four transactions (funding and trustlines) are in the result file. The run uses only its own fresh keys and wallet: it never signs for Pepe's account or the deployment's owner, and it never pays the deployment's merchant.

An attempt three minutes earlier (03:46 UTC) stopped at the stranger check: the stranger had no USDC trustline, so the token failed (#13) before the guard ran. The demo recovered the channel, `recover --sweep` cleaned up, and the stranger now gets a trustline.

## channel-guard v5 (Stellar testnet, 2026-12-22 04:53-04:55 UTC)

All of this is in [`result-testnet.json`](result-testnet.json). It holds addresses, WASM hashes, rule IDs, the simulated verdicts and eight transactions, each one successful on Horizon.

| Step | Who signs | Result |
|---|---|---|
| Deploy a wallet running WASM `c514d35e…` (canonical OZ v0.8.0, per SAK's [deployment manifest](https://github.com/stellar/smart-account-kit/blob/main/docs/deployments-stellar-accounts-0.8-2026-10-25.md)). The owner is an Ed25519 key on SAK's testnet Ed25519 verifier `CAAVTMCB…` | fee payer | [`3c5ddb66…`](https://stellar.expert/explorer/testnet/tx/3c5ddb6691acd39d7f8ca8c93e5679b00a44515942a4545c5d0f5d2950d6f2ff). The WASM hash is read back from the ledger and checked |
| Send 1 testnet USDC to the wallet | fee payer | [`ae955884…`](https://stellar.expert/explorer/testnet/tx/ae955884869b7f3caec67653b612ca3a45dbe8c8739a9824a569f8296e0dabdc) |
| `kit.rules.add(Default, "agent", [agent key], {channel-guard v5: GuardParams})` | owner (rule 0) | [`d34255b9…`](https://stellar.expert/explorer/testnet/tx/d34255b965fc86c40a7d4bce382175a8f5f7ac022d4f3a092d51e821755602dc). Rule 1 is created, and the guard's `params(1, wallet)` reads them back |
| `factory.open`: a 0.1 USDC channel to the approved provider, refund wait 12 | agent (rule 1 only) | [`88ae2dc6…`](https://stellar.expert/explorer/testnet/tx/88ae2dc6bfcdad7bdc0994ffd4d1b76f0326d7367bb79d7f6dc94a11884572a8). The guard's `channel_provider` returns the provider, and `spent_today` = 0.1 USDC |
| `usdc.transfer(wallet → provider)` | agent, **simulated only** | refused with channel-guard **#4110 UnexpectedTransfer** |
| `factory.open(to = stranger)` | agent, **simulated only** | refused with channel-guard **#4104 ProviderNotApproved** |
| `channel.close_start`, then `channel.refund` after 12 ledgers | agent (rule 1 only) | [`6b153100…`](https://stellar.expert/explorer/testnet/tx/6b1531001fd3f86729e452aa3b7309ed2b28de89e8d7181e772f7187cb1947ed), [`c7b4390c…`](https://stellar.expert/explorer/testnet/tx/c7b4390c2aca984a3188c91c1df13ab862a927c8c1ff5f6d2366f1705fb9f5f5). The wallet is back at 1 USDC |

Smart Account Kit made every signature. For transactions it used `kit.multiSigners.adminOperation` / `operation` with keys added through `kit.externalSigners.addEd25519FromSecret`. For the simulations it used `signAuthEntryWithSigners`. The rule is chosen explicitly: rule 0 for the owner, and the agent's rule for every auth context of the agent's calls. Nothing in this package uses this repo's own signer (`src/lib/soroban.ts`).

What is not stock SAK, and why:

- **Creating the wallet.** SAK's `createWallet` makes a WebAuthn passkey wallet, which needs a browser. For an Ed25519 owner, the demo deploys the same canonical WASM with SAK's own contract bindings (`smart-account-kit-bindings` `Client.deploy`, the client the kit exposes as `kit.wallet`).
- **Connecting the kit.** SAK's `connectWallet` accepts only a passkey credential, verified against an indexer. The demo calls the kit's internal `setConnectedState(contractId, label)`, the same step its connect flow ends with ([`src/kit.ts`](src/kit.ts), `attachWallet`). A browser app with a passkey owner does not need this.
- **Error codes.** SAK's error registry covers 3000–3227, not channel-guard's 4100–4115 (4100–4117 in v6). A policy failure arrives as `Error(Auth, InvalidAction)`, so the demo reads the guard's code from the simulation's diagnostic events.

## Run it

```bash
cd interop/sak
pnpm install --ignore-workspace --allow-build esbuild   # or plain `pnpm install`: this folder's own pnpm-workspace.yaml approves esbuild
pnpm run demo        # about 2 minutes, a minute of it the 12-ledger refund wait
pnpm run demo -- --target targets/v6.json   # the same on channel-guard v6, plus a real merchant payment
pnpm run check       # typecheck + offline tests
```

The demo needs Node 22.12+ and internet access to testnet: friendbot, Horizon, Soroban RPC and the testnet DEX. It buys exactly the 1 testnet USDC it needs (a strict-receive path payment, capped at 100 XLM). It writes fresh secrets and the run's progress to `data/` (gitignored).

Where the public result goes:

- A run that passes every check on the default target replaces [`result-testnet.json`](result-testnet.json) (or writes where `--out <file>` says).
- A passing run on another target writes `result-testnet.<target file name>.json`, so the v5 evidence stays (the v6 run wrote [`result-testnet.v6.json`](result-testnet.v6.json)).
- A failed or incomplete run writes to `data/result-incomplete-<time>.json` and never touches a committed file.

### If a run stops half way

Once the channel is open, the demo always runs `close_start` and `refund`, even when a read or a refusal simulation fails. If the process itself dies (network down, Ctrl-C), finish the run from its run file:

```bash
pnpm run recover -- data/run-<time>.json            # the agent closes and refunds the channel
pnpm run recover -- data/run-<time>.json --sweep    # ... then the owner empties the wallet and the fee payer sells its USDC back to XLM
```

`pnpm run demo -- --leave-open` stops right after the channel is opened, to try this. On 2026-12-22 (testnet) a `--leave-open` run followed by `recover --sweep` sent close_start [`74f584b2…`](https://stellar.expert/explorer/testnet/tx/74f584b255f1ad7f430dcb7b123d10931258be813b4592e6aeed47d0a4815e28), refund [`9ebd77e0…`](https://stellar.expert/explorer/testnet/tx/9ebd77e00499cc557e29d8bfe9b76c0248ceb6dbfca8fe1e88cdf3307471070d), the owner's sweep [`e58b2184…`](https://stellar.expert/explorer/testnet/tx/e58b2184d1089b31eff753e34d10ce85cf7f4177c3040fc64b7424c8f81b809f) and the sale back to XLM [`b2e89df7…`](https://stellar.expert/explorer/testnet/tx/b2e89df71b725b4383758b37a0dab811abef530f99e5c1a3c493d4889ff81c36). Running it again found nothing left to recover.

### Another channel-guard deployment (v6)

The guard target is a JSON file, [`targets/v5-testnet.json`](targets/v5-testnet.json) by default:

```json
{ "paramsVersion": 5, "channelGuard": "C…", "factory": "C…", "usdc": "C…" }
```

For a v6 deployment, `paramsVersion: 6` also sends `merchants` (default `[]`) and `max_payment` (default `0`) in `GuardParams`. See [`targets/v6-example.json`](targets/v6-example.json), and [`targets/v6.json`](targets/v6.json) for the live v6. With `"freshMerchant": true` the demo creates its own merchant account, puts it first in `merchants`, and the agent pays it once for real (0.01 USDC, or `max_payment` if smaller). [`src/merchant.ts`](src/merchant.ts) holds this plan; if the guard would refuse the payment (for example `max_payment` 0), the demo stops before sending it.

The expected refusals follow the version ([`src/expect.ts`](src/expect.ts)). In v5 the agent's direct transfer to the provider is #4110 UnexpectedTransfer. In v6 a direct transfer is a payment to a merchant, so the same call is #4116 MerchantNotApproved (the provider is not a merchant), and so is a transfer to the stranger. When the v6 target lists merchants, the demo also simulates a payment of `max_payment + 1` to the first one and expects #4117 PaymentTooLarge. The open to a stranger is #4104 in both.

```bash
pnpm run demo -- --target targets/my-v6.json
pnpm run demo -- --target ../../deployments/testnet.json --params-version 6   # a deployments file has no paramsVersion; its maxPayment is read as max_payment
```

## Leash your own SAK wallet

From a wallet your kit is connected to, the owner adds one rule:

```ts
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { createEd25519Signer } from "smart-account-kit";

// GuardParams is a contracttype struct: an ScMap with Symbol keys in sorted order.
const field = (k: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val });
const guardParams = xdr.ScVal.scvMap([
  field("commitment_key", xdr.ScVal.scvBytes(voucherPublicKey)),          // 32 bytes; signs the agent's vouchers
  field("daily_limit", nativeToScVal(10_000_000n, { type: "i128" })),     // 1 USDC per UTC day
  field("factory", new Address(CHANNEL_FACTORY).toScVal()),
  field("max_refund_wait", xdr.ScVal.scvU32(120)),                        // ledgers
  field("providers", xdr.ScVal.scvVec([new Address(PROVIDER).toScVal()])),
  field("token", new Address(USDC_SAC).toScVal()),
]);

const tx = await kit.rules.add(
  { tag: "Default", values: undefined },
  "agent",
  [createEd25519Signer(ED25519_VERIFIER, agentPublicKey)],                // the agent's key, and only it
  new Map([[CHANNEL_GUARD, guardParams]]),                                // the only policy
);
await kit.signAndSubmitAdmin(tx);                                         // owner signs (passkey); the demo uses multiSigners.adminOperation
```

[`src/guard-params.ts`](src/guard-params.ts) builds the same value for v5 and v6. The testnet IDs are in [`targets/v6.json`](targets/v6.json) (v6) and [`targets/v5-testnet.json`](targets/v5-testnet.json) (v5). When the agent signs, it must name its own rule for every auth context (`resolveContextRuleIds`). See `sakSubmit` in [`demo.ts`](demo.ts).

## Limits

- **Testnet only.** Runs are recorded for channel-guard v5 and v6, each with one wallet and one agent rule.
- **The owner rule can always override.** The owner's Default rule has no policy, so the owner can remove the agent rule, change the guard's parameters or move the money. That is intended: the leash binds the agent, not the owner.
- **The agent's key must be in no other rule.** A second rule without channel-guard would be a way around it.
- **An approval can outlive an unexecuted call, within one ledger.** channel-guard runs inside the account's `__check_auth`. It sees every call the agent signed, including calls the transaction never makes. An `open` the agent signed but did not execute still writes the guard's approval for the deposit, and that approval stays usable for the rest of that ledger. The next pepe-account closes this gap in its own `__check_auth`. A third-party wallet such as this one runs the stock OpenZeppelin account, so it does not have that protection. The approval is never valid in a later ledger.
- **The guard does not check vouchers.** Money inside an open channel can be spent with that provider until the channel closes. The budget counts deposits, not spending. See [docs/USE-CHANNEL-GUARD.md](../../docs/USE-CHANNEL-GUARD.md).
- **The SAK workarounds above** depend on SAK 0.11.1 internals (`setConnectedState`). A future SAK version may change them.
