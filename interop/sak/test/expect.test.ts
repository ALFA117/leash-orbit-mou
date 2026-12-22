import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import { GUARD_ERRORS, expectedDirectTransferCode, merchantOverLimitCheck, verdict } from "../src/expect.ts";
import { loadTarget, parseTarget } from "../src/target.ts";

const ids = {
  channelGuard: "CCRPOTAZQCY4NLIEPEPE6EIDMZYBB6VFKPOLGPRGANDQWDXJS3TYTGZG",
  factory: "CAGHXBR44CYEZVJ3NWGDWDWVE5XV3BU3CKQEA2J2H46H2NTRWZHR6HN4",
  usdc: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
};
const provider = Keypair.random().publicKey();
const merchant = Keypair.random().publicKey();

test("v5: a direct transfer from the wallet is #4110 UnexpectedTransfer", () => {
  assert.equal(expectedDirectTransferCode(loadTarget(), provider, 100_000n), 4110);
});

test("v6 with no merchants (the example target): the provider is not a merchant, #4116", () => {
  const t = parseTarget({ ...ids, paramsVersion: 6 }, "f");
  assert.equal(expectedDirectTransferCode(t, provider, 100_000n), 4116);
  assert.equal(merchantOverLimitCheck(t), undefined);
});

test("v6 with a merchant: over max_payment is #4117, within it is allowed", () => {
  const t = parseTarget({ ...ids, paramsVersion: 6, merchants: [merchant], max_payment: "500000" }, "f");
  assert.equal(expectedDirectTransferCode(t, merchant, 500_001n), 4117);
  assert.equal(expectedDirectTransferCode(t, merchant, 500_000n), null);
  assert.equal(expectedDirectTransferCode(t, merchant, 0n), 4106);
  assert.equal(expectedDirectTransferCode(t, provider, 1n), 4116);
  assert.deepEqual(merchantOverLimitCheck(t), { to: merchant, amount: 500_001n, code: 4117 });
});

test("v6 with max_payment 0: direct payments are off, #4117 even to a merchant", () => {
  const t = parseTarget({ ...ids, paramsVersion: 6, merchants: [merchant] }, "f");
  assert.equal(expectedDirectTransferCode(t, merchant, 1n), 4117);
  assert.deepEqual(merchantOverLimitCheck(t), { to: merchant, amount: 1n, code: 4117 });
});

test("the error table names every v5 and v6 code", () => {
  for (let c = 4100; c <= 4117; c++) assert.ok(GUARD_ERRORS[c], `missing ${c}`);
  assert.equal(GUARD_ERRORS[4116], "MerchantNotApproved");
  assert.equal(GUARD_ERRORS[4117], "PaymentTooLarge");
});

test("a verdict passes only on the expected guard code, or on success when none is expected", () => {
  const g = ids.channelGuard;
  const other = ids.factory;
  assert.equal(verdict("c", g, true, [{ contract: g, code: 4116 }], 4116).ok, true);
  assert.equal(verdict("c", g, true, [{ contract: g, code: 4116 }], 4110).ok, false);
  assert.equal(verdict("c", g, true, [{ contract: other, code: 4116 }], 4116).ok, false);
  assert.equal(verdict("c", g, false, [], 4110).ok, false);
  assert.equal(verdict("c", g, false, [], null).ok, true);
  assert.equal(verdict("c", g, true, [{ contract: g, code: 4116 }], null).ok, false);
  assert.equal(verdict("c", g, true, [{ contract: g, code: 4110 }], 4110).guardError, "UnexpectedTransfer");
});
