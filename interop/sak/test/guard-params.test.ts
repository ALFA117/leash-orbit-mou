import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { guardParamsKeys, guardParamsScVal } from "../src/guard-params.ts";
import { parseTarget } from "../src/target.ts";

const V5 = {
  paramsVersion: 5,
  channelGuard: "CCRPOTAZQCY4NLIEPEPE6EIDMZYBB6VFKPOLGPRGANDQWDXJS3TYTGZG",
  factory: "CAGHXBR44CYEZVJ3NWGDWDWVE5XV3BU3CKQEA2J2H46H2NTRWZHR6HN4",
  usdc: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
};
const provider = Keypair.random().publicKey();
const input = { providers: [provider], commitmentKeyHex: "11".repeat(32), dailyLimit: 10_000_000n, maxRefundWait: 120 };

function keysOf(v: xdr.ScVal): string[] {
  return (v.value as xdr.ScMapEntry[]).map((e) => String(e.key.value));
}

test("v5 GuardParams is a map with the six fields in sorted order", () => {
  const v = guardParamsScVal(parseTarget(V5, "v5"), input);
  assert.equal(v.type, "scvMap");
  assert.deepEqual(keysOf(v), ["commitment_key", "daily_limit", "factory", "max_refund_wait", "providers", "token"]);
  const n = scValToNative(v) as Record<string, unknown>;
  assert.equal(n.factory, V5.factory);
  assert.equal(n.token, V5.usdc);
  assert.deepEqual(n.providers, [provider]);
  assert.equal(n.daily_limit, 10_000_000n);
  assert.equal(n.max_refund_wait, 120);
  assert.equal(Buffer.from(n.commitment_key as Uint8Array).toString("hex"), "11".repeat(32));
});

test("daily_limit is an i128 and max_refund_wait a u32, as the contract expects", () => {
  const v = guardParamsScVal(parseTarget(V5, "v5"), input);
  const byKey = new Map((v.value as xdr.ScMapEntry[]).map((e) => [String(e.key.value), e.val.type]));
  assert.equal(byKey.get("daily_limit"), "scvI128");
  assert.equal(byKey.get("max_refund_wait"), "scvU32");
  assert.equal(byKey.get("commitment_key"), "scvBytes");
});

test("v6 adds merchants and max_payment, still sorted", () => {
  const merchant = Keypair.random().publicKey();
  const t = parseTarget({ ...V5, paramsVersion: 6, merchants: [merchant], max_payment: "2500000" }, "v6");
  const v = guardParamsScVal(t, input);
  assert.deepEqual(keysOf(v), guardParamsKeys(6));
  assert.deepEqual(guardParamsKeys(6), [
    "commitment_key", "daily_limit", "factory", "max_payment", "max_refund_wait", "merchants", "providers", "token",
  ]);
  const n = scValToNative(v) as Record<string, unknown>;
  assert.deepEqual(n.merchants, [merchant]);
  assert.equal(n.max_payment, 2_500_000n);
});

test("bad inputs are refused before anything is sent", () => {
  const t = parseTarget(V5, "v5");
  assert.throws(() => guardParamsScVal(t, { ...input, commitmentKeyHex: "11" }), /32 bytes/);
  assert.throws(() => guardParamsScVal(t, { ...input, dailyLimit: 0n }), /positive/);
  assert.throws(() => guardParamsScVal(t, { ...input, maxRefundWait: -1 }), /u32/);
});
