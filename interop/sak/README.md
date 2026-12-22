# channel-guard on a Smart Account Kit wallet

This package shows that channel-guard can leash a **standard OpenZeppelin `stellar-accounts` v0.8.0 smart account** created with [Smart Account Kit](https://github.com/stellar/smart-account-kit) 0.11.1. The wallet runs the canonical account WASM that SAK wallets use. channel-guard goes in through the account's ordinary `add_context_rule`, and no account code is custom.

> Testnet only. channel-guard is not audited. Every key in the demo is created fresh for the run.

## What one run proved (Stellar testnet, 2026-12-22 UTC)

All of this is in [`result-testnet.json`](result-testnet.json). It holds addresses, WASM hashes, rule IDs, the simulated verdicts and eight transactions, each one successful on Horizon.

| Step | Who signs | Result |
|---|---|---|
| Deploy a wallet running WASM `c514d35e…` (canonical OZ v0.8.0, per SAK's [deployment manifest](https://github.com/stellar/smart-account-kit/blob/main/docs/deployments-stellar-accounts-0.8-2026-10-25.md)). The owner is an Ed25519 key on SAK's testnet Ed25519 verifier `CAAVTMCB…` | fee payer | [`a400d1c5…`](https://stellar.expert/explorer/testnet/tx/a400d1c5ebd13e99f01f8a2c418b16ce44b837b1bcb236a2a4f4bd11ffdd8959). The WASM hash is read back from the ledger and checked |
| Send 1 testnet USDC to the wallet | fee payer | [`4999479c…`](https://stellar.expert/explorer/testnet/tx/4999479c17f3e3e0f7b310c8e40aa1288cde8a4ceda92b68c9839572956b9f09) |
| `kit.rules.add(Default, "agent", [agent key], {channel-guard v5: GuardParams})` | owner (rule 0) | [`cff2002a…`](https://stellar.expert/explorer/testnet/tx/cff2002abaac5a9d8c6a766146fbb9cc3c7cbe37e6837bf3684ae4f4f4899a95). Rule 1 is created, and the guard's `params(1, wallet)` reads them back |
| `factory.open`: a 0.1 USDC channel to the approved provider, refund wait 12 | agent (rule 1 only) | [`211ef0d6…`](https://stellar.expert/explorer/testnet/tx/211ef0d6cfef28c577a5724c92955c56029334dafa76871dcfc928379a310759). The guard's `channel_provider` returns the provider, and `spent_today` = 0.1 USDC |
| `usdc.transfer(wallet → provider)` | agent, **simulated only** | refused with channel-guard **#4110 UnexpectedTransfer** |
| `factory.open(to = stranger)` | agent, **simulated only** | refused with channel-guard **#4104 ProviderNotApproved** |
| `channel.close_start`, then `channel.refund` after 12 ledgers | agent (rule 1 only) | [`41c6edc1…`](https://stellar.expert/explorer/testnet/tx/41c6edc1f8812c81945ad4af4bf53bfd21f2b6633c7fd961b6ca8bb1aa9627a3), [`dcf6f5c7…`](https://stellar.expert/explorer/testnet/tx/dcf6f5c79bf8e4e4c724af0d706904b301d5dedbeb2bf286a6db2d7a50421af5). The wallet is back at 1 USDC |

Smart Account Kit made every signature. For transactions it used `kit.multiSigners.adminOperation` / `operation` with keys added through `kit.externalSigners.addEd25519FromSecret`. For the simulations it used `signAuthEntryWithSigners`. The rule is chosen explicitly: rule 0 for the owner, and the agent's rule for every auth context of the agent's calls. Nothing in this package uses this repo's own signer (`src/lib/soroban.ts`).

What is not stock SAK, and why:

- **Creating the wallet.** SAK's `createWallet` makes a WebAuthn passkey wallet, which needs a browser. For an Ed25519 owner, the demo deploys the same canonical WASM with SAK's own contract bindings (`smart-account-kit-bindings` `Client.deploy`, the client the kit exposes as `kit.wallet`).
- **Connecting the kit.** SAK's `connectWallet` accepts only a passkey credential, verified against an indexer. The demo calls the kit's internal `setConnectedState(contractId, label)`, the same step its connect flow ends with ([`src/kit.ts`](src/kit.ts), `attachWallet`). A browser app with a passkey owner does not need this.
- **Error codes.** SAK's error registry covers 3000–3227, not channel-guard's 4100–4115. A policy failure arrives as `Error(Auth, InvalidAction)`, so the demo reads the guard's code from the simulation's diagnostic events.

## Run it

```bash
cd interop/sak
pnpm install --ignore-workspace --allow-build esbuild   # or plain `pnpm install`: this folder's own pnpm-workspace.yaml approves esbuild
pnpm run demo        # about 2 minutes, a minute of it the 12-ledger refund wait
pnpm run check       # typecheck + offline tests
```

The demo needs Node 22.12+ and internet access to testnet: friendbot, Horizon, Soroban RPC and the testnet DEX. It writes fresh secrets to `data/` (gitignored) and overwrites `result-testnet.json`.

### Another channel-guard deployment (v6)

The guard target is a JSON file, [`targets/v5-testnet.json`](targets/v5-testnet.json) by default:

```json
{ "paramsVersion": 5, "channelGuard": "C…", "factory": "C…", "usdc": "C…" }
```

For a v6 deployment, `paramsVersion: 6` also sends `merchants` (default `[]`) and `max_payment` (default `0`) in `GuardParams`. See [`targets/v6-example.json`](targets/v6-example.json).

```bash
pnpm run demo -- --target targets/my-v6.json
pnpm run demo -- --target ../../deployments/testnet-v6.json --params-version 6   # a deployments file has no paramsVersion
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

[`src/guard-params.ts`](src/guard-params.ts) builds the same value for v5 and v6. The testnet IDs are in [`targets/v5-testnet.json`](targets/v5-testnet.json). When the agent signs, it must name its own rule for every auth context (`resolveContextRuleIds`). See `sakSubmit` in [`demo.ts`](demo.ts).

## Limits

- **Testnet and channel-guard v5 only.** v6 is supported by the target file but has not been run here.
- **The owner rule can always override.** The owner's Default rule has no policy, so the owner can remove the agent rule, change the guard's parameters or move the money. That is intended: the leash binds the agent, not the owner.
- **The agent's key must be in no other rule.** A second rule without channel-guard would be a way around it.
- **An approval can outlive an unexecuted call, within one ledger.** channel-guard runs inside the account's `__check_auth`. It sees every call the agent signed, including calls the transaction never makes. An `open` the agent signed but did not execute still writes the guard's approval for the deposit, and that approval stays usable for the rest of that ledger. The next pepe-account closes this gap in its own `__check_auth`. A third-party wallet such as this one runs the stock OpenZeppelin account, so it does not have that protection. The approval is never valid in a later ledger.
- **The guard does not check vouchers.** Money inside an open channel can be spent with that provider until the channel closes. The budget counts deposits, not spending. See [docs/USE-CHANNEL-GUARD.md](../../docs/USE-CHANNEL-GUARD.md).
- **The SAK workarounds above** depend on SAK 0.11.1 internals (`setConnectedState`). A future SAK version may change them.
