/**
 * channel-guard's install parameters (`GuardParams` in
 * contracts/channel-guard/src/guard.rs) as an ScVal.
 *
 * A `#[contracttype]` struct is encoded as an ScMap with one Symbol key per
 * field, sorted by key. v6 adds `merchants` and `max_payment`.
 */
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { GuardTarget } from "./target.ts";

export interface GuardParamsInput {
  providers: string[];
  /** ed25519 public key that signs the agent's vouchers, 32 bytes hex. */
  commitmentKeyHex: string;
  /** Token base units per UTC day (USDC has 7 decimals). */
  dailyLimit: bigint;
  /** Ledgers. */
  maxRefundWait: number;
}

/** Field names in the order the contract encodes them. */
export function guardParamsKeys(version: 5 | 6): string[] {
  const keys = ["factory", "token", "providers", "commitment_key", "daily_limit", "max_refund_wait"];
  if (version === 6) keys.push("merchants", "max_payment");
  return keys.sort();
}

export function guardParamsScVal(target: GuardTarget, p: GuardParamsInput): xdr.ScVal {
  const key = Buffer.from(p.commitmentKeyHex, "hex");
  if (key.length !== 32) throw new Error("commitment key must be 32 bytes");
  if (p.dailyLimit <= 0n) throw new Error("daily limit must be positive");
  if (!Number.isInteger(p.maxRefundWait) || p.maxRefundWait < 0 || p.maxRefundWait > 0xffffffff) {
    throw new Error("max refund wait must be a u32");
  }
  const addresses = (list: string[]) => xdr.ScVal.scvVec(list.map((a) => new Address(a).toScVal()));
  const fields: Record<string, xdr.ScVal> = {
    factory: new Address(target.factory).toScVal(),
    token: new Address(target.usdc).toScVal(),
    providers: addresses(p.providers),
    commitment_key: xdr.ScVal.scvBytes(key),
    daily_limit: nativeToScVal(p.dailyLimit, { type: "i128" }),
    max_refund_wait: xdr.ScVal.scvU32(p.maxRefundWait),
  };
  if (target.paramsVersion === 6) {
    fields.merchants = addresses(target.merchants);
    fields.max_payment = nativeToScVal(target.maxPayment, { type: "i128" });
  }
  return xdr.ScVal.scvMap(
    guardParamsKeys(target.paramsVersion).map((k) => {
      const val = fields[k];
      if (!val) throw new Error(`missing GuardParams field ${k}`);
      return new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val });
    }),
  );
}
