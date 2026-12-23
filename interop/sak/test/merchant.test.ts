import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTarget } from "../src/target.ts";
import { merchantOverLimitCheck } from "../src/expect.ts";
import { DIRECT_AMOUNT, expectedFinalBalance, merchantPaymentAmount, plannedMerchantPayment, wantsFreshMerchant, withFreshMerchant } from "../src/merchant.ts";

const base = {
  channelGuard: "CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X",
  factory: "CABBADEKVXV2UFXKZ6JAAPF2N4BODO4OY6QROM4IIBZO2RD4YFKJZWP6",
  usdc: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
};
const LISTED = "GBTO6E3JVAR3CW6ZAZJTHRILF66WTCNAM3ZUE34YYJIULRVQYZ2NBRRK";
const FRESH = "GA7V3UHTYSR6BGCFP6DLXUPOG4LMZWKTVEBKBCCFPVWMYELDARCTNQCS";

const v6 = (maxPayment: string, freshMerchant = true) =>
  parseTarget({ ...base, paramsVersion: 6, merchants: [LISTED], max_payment: maxPayment, freshMerchant }, "f");

test("only a v6 target with freshMerchant: true gets a fresh merchant", () => {
  assert.equal(wantsFreshMerchant(v6("1000000")), true);
  assert.equal(wantsFreshMerchant(v6("1000000", false)), false);
  assert.equal(wantsFreshMerchant(parseTarget({ ...base, paramsVersion: 5, freshMerchant: true }, "f")), false);
});

test("the fresh merchant goes first in merchants, before the file's own", () => {
  const t = withFreshMerchant(v6("1000000"), FRESH);
  assert.deepEqual(t.merchants, [FRESH, LISTED]);
  // so the #4117 check targets our own merchant, never the listed one
  assert.equal(merchantOverLimitCheck(t)?.to, FRESH);
  assert.equal(merchantOverLimitCheck(t)?.amount, 1_000_001n);
  assert.equal(merchantOverLimitCheck(t)?.code, 4117);
  // no fresh merchant: the target is unchanged
  const plain = v6("1000000", false);
  assert.equal(withFreshMerchant(plain, undefined), plain);
  assert.throws(() => withFreshMerchant(plain, FRESH), /freshMerchant/);
});

test("the payment is 0.01 USDC, or max_payment when that is smaller", () => {
  assert.equal(DIRECT_AMOUNT, 100_000n);
  assert.equal(merchantPaymentAmount(1_000_000n), 100_000n);
  assert.equal(merchantPaymentAmount(100_000n), 100_000n);
  assert.equal(merchantPaymentAmount(40_000n), 40_000n);
  assert.equal(merchantPaymentAmount(0n), 0n);
});

test("the planned payment is checked against the guard's rules before anything is sent", () => {
  assert.equal(plannedMerchantPayment(withFreshMerchant(v6("1000000"), FRESH), FRESH), 100_000n);
  assert.equal(plannedMerchantPayment(withFreshMerchant(v6("40000"), FRESH), FRESH), 40_000n);
  // max_payment 0: the amount is 0, which the guard refuses (#4106), so the demo throws instead of sending
  assert.throws(() => plannedMerchantPayment(withFreshMerchant(v6("0"), FRESH), FRESH), /would be refused.*#4106/);
  // a merchant that is not in the list (#4116)
  assert.throws(() => plannedMerchantPayment(v6("1000000", false), FRESH), /#4116/);
});

test("the wallet ends with what it was funded minus the merchant payment", () => {
  assert.equal(expectedFinalBalance(10_000_000n, 100_000n), 9_900_000n);
  assert.equal(expectedFinalBalance(10_000_000n, 0n), 10_000_000n);
});
