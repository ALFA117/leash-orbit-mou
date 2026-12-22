import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DEFAULT_TARGET_FILE, PACKAGE_DIR, loadTarget, parseTarget, targetFromArgs } from "../src/target.ts";

const base = {
  channelGuard: "CCRPOTAZQCY4NLIEPEPE6EIDMZYBB6VFKPOLGPRGANDQWDXJS3TYTGZG",
  factory: "CAGHXBR44CYEZVJ3NWGDWDWVE5XV3BU3CKQEA2J2H46H2NTRWZHR6HN4",
  usdc: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
};

test("the default target is channel-guard v5 on testnet", () => {
  const t = loadTarget();
  assert.equal(t.paramsVersion, 5);
  assert.equal(t.channelGuard, base.channelGuard);
  assert.equal(t.factory, base.factory);
  assert.equal(t.usdc, base.usdc);
  assert.deepEqual(t.merchants, []);
  assert.equal(t.maxPayment, 0n);
});

test("the default target matches the repo's deployments/testnet.json", () => {
  const dep = loadTarget(join(PACKAGE_DIR, "..", "..", "deployments", "testnet.json"), 5);
  const t = loadTarget(DEFAULT_TARGET_FILE);
  assert.equal(dep.channelGuard, t.channelGuard);
  assert.equal(dep.factory, t.factory);
  assert.equal(dep.usdc, t.usdc);
});

test("paramsVersion must be 5 or 6, unless overridden", () => {
  assert.throws(() => parseTarget(base, "f"), /paramsVersion/);
  assert.throws(() => parseTarget({ ...base, paramsVersion: 7 }, "f"), /paramsVersion/);
  assert.equal(parseTarget(base, "f", 6).paramsVersion, 6);
});

test("v6 defaults merchants to empty and max_payment to 0", () => {
  const t = parseTarget({ ...base, paramsVersion: 6 }, "f");
  assert.deepEqual(t.merchants, []);
  assert.equal(t.maxPayment, 0n);
});

test("contract IDs and v6 fields are validated", () => {
  assert.throws(() => parseTarget({ ...base, paramsVersion: 5, factory: "GABC" }, "f"), /factory/);
  assert.throws(() => parseTarget({ ...base, paramsVersion: 6, merchants: ["nope"] }, "f"), /merchants/);
  assert.throws(() => parseTarget({ ...base, paramsVersion: 6, max_payment: "-1" }, "f"), /max_payment/);
  assert.throws(() => parseTarget({ ...base, paramsVersion: 5, networkPassphrase: "Public Global Stellar Network ; September 2015" }, "f"), /testnet/);
});

test("--target and --params-version are read from argv", () => {
  const t = targetFromArgs(["--target", join(PACKAGE_DIR, "..", "..", "deployments", "testnet.json"), "--params-version", "6"], {});
  assert.equal(t.paramsVersion, 6);
  assert.equal(t.channelGuard, base.channelGuard);
  assert.equal(targetFromArgs([], {}).file, DEFAULT_TARGET_FILE);
});
