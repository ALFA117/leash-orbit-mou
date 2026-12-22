/**
 * Building contract calls and sending them through Smart Account Kit with one
 * Ed25519 signer under one context rule.
 */
import { contract, scValToNative, type Keypair, type rpc, type xdr } from "@stellar/stellar-sdk";
import type { SelectedSigner, SmartAccountKit } from "smart-account-kit";
import { waitForTx } from "./chain.ts";
import { sameRuleForEveryContext } from "./kit.ts";
import type { GuardTarget } from "./target.ts";

export interface Submitted {
  hash: string;
  ledger: number;
  returnValue?: xdr.ScVal;
}

/** An unsigned call with `feePayer` as the transaction source, ready for SAK to sign. */
export function buildCall(target: GuardTarget, feePayer: Keypair, contractId: string, method: string, args: xdr.ScVal[]): Promise<contract.AssembledTransaction<unknown>> {
  return contract.AssembledTransaction.build({
    contractId,
    method,
    args,
    networkPassphrase: target.networkPassphrase,
    rpcUrl: target.rpcUrl,
    publicKey: feePayer.publicKey(),
    parseResultXdr: (r: xdr.ScVal) => scValToNative(r),
    timeoutInSeconds: 60,
  });
}

/** Signs a built transaction with one SAK Ed25519 signer under one rule, submits it through SAK, waits for it. */
export async function sakSubmit<T>(kit: SmartAccountKit, server: rpc.Server, tx: contract.AssembledTransaction<T>, signer: SelectedSigner, ruleId: number, admin: boolean): Promise<Submitted> {
  const opts = { resolveContextRuleIds: sameRuleForEveryContext(ruleId) };
  const res = admin ? await kit.multiSigners.adminOperation(tx, [signer], opts) : await kit.multiSigners.operation(tx, [signer], opts);
  if (!res.success && !res.hash) throw new Error(`Smart Account Kit: ${describe(res.error)}`);
  if (!res.hash) throw new Error("Smart Account Kit returned no hash");
  const got = await waitForTx(server, res.hash); // SAK polls ~10 s; wait longer if the network is slow
  return { hash: res.hash, ledger: got.ledger, returnValue: got.returnValue };
}

export function describe(e: unknown): string {
  if (e instanceof Error) return e.message;
  return typeof e === "string" ? e : JSON.stringify(e);
}
