import { test } from "node:test";
import assert from "node:assert/strict";
import { fromUnits, plusPercent, toUnits } from "../src/funding.ts";

test("amounts convert between 7-decimal strings and base units", () => {
  assert.equal(toUnits("1"), 10_000_000n);
  assert.equal(toUnits("12.3456789"), 123_456_789n);
  assert.equal(fromUnits(10_000_000n), "1.0000000");
  assert.equal(fromUnits(1n), "0.0000001");
});

test("the XLM cap for a strict-receive buy is the quote plus 5 %, rounded up", () => {
  assert.equal(plusPercent(100n, 5n), 105n);
  assert.equal(plusPercent(1n, 5n), 2n);
  assert.equal(plusPercent(toUnits("4.4"), 5n), toUnits("4.62"));
});
