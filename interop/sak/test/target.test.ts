import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_TARGET_FILE, PACKAGE_DIR, loadTarget, parseTarget, resultFile, runFlags, targetFromArgs } from "../src/target.ts";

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

const DEPLOYMENTS = join(PACKAGE_DIR, "..", "..", "deployments");

test("the default target matches the repo's v5 deployment (deployments/testnet.v5.json)", () => {
  const dep = loadTarget(join(DEPLOYMENTS, "testnet.v5.json"), 5);
  const t = loadTarget(DEFAULT_TARGET_FILE);
  assert.equal(dep.channelGuard, t.channelGuard);
  assert.equal(dep.factory, t.factory);
  assert.equal(dep.usdc, t.usdc);
});

test("deployments/testnet.json loads as a v6 target with its maxPayment and merchants", () => {
  const raw = JSON.parse(readFileSync(join(DEPLOYMENTS, "testnet.json"), "utf8")) as { merchants: string[]; maxPayment: string };
  const dep = loadTarget(join(DEPLOYMENTS, "testnet.json"), 6);
  assert.equal(dep.maxPayment, 1_000_000n);
  assert.equal(dep.maxPayment, BigInt(raw.maxPayment));
  assert.deepEqual(dep.merchants, raw.merchants);
});

test("targets/v6.json matches the live v6 deployment (deployments/testnet.json)", () => {
  const dep = loadTarget(join(DEPLOYMENTS, "testnet.json"), 6);
  const t = loadTarget(join(PACKAGE_DIR, "targets", "v6.json"));
  assert.equal(t.paramsVersion, 6);
  assert.equal(t.channelGuard, dep.channelGuard);
  assert.equal(t.factory, dep.factory);
  assert.equal(t.usdc, dep.usdc);
  assert.deepEqual(t.merchants, dep.merchants);
  assert.equal(t.maxPayment, dep.maxPayment);
  assert.equal(t.freshMerchant, true);
});

test("max_payment is read from max_payment or maxPayment, and the two must agree", () => {
  assert.equal(parseTarget({ ...base, paramsVersion: 6, maxPayment: "500" }, "f").maxPayment, 500n);
  assert.equal(parseTarget({ ...base, paramsVersion: 6, max_payment: "700" }, "f").maxPayment, 700n);
  assert.equal(parseTarget({ ...base, paramsVersion: 6, max_payment: "700", maxPayment: 700 }, "f").maxPayment, 700n);
  assert.throws(() => parseTarget({ ...base, paramsVersion: 6, max_payment: "700", maxPayment: "500" }, "f"), /disagree/);
  assert.throws(() => parseTarget({ ...base, paramsVersion: 6, maxPayment: "-1" }, "f"), /max_payment/);
});

test("paramsVersion must be 5 or 6, unless overridden", () => {
  assert.throws(() => parseTarget(base, "f"), /paramsVersion/);
  assert.throws(() => parseTarget({ ...base, paramsVersion: 7 }, "f"), /paramsVersion/);
  assert.equal(parseTarget(base, "f", 6).paramsVersion, 6);
});

test("v6 defaults merchants to empty, max_payment to 0 and freshMerchant to false", () => {
  const t = parseTarget({ ...base, paramsVersion: 6 }, "f");
  assert.deepEqual(t.merchants, []);
  assert.equal(t.maxPayment, 0n);
  assert.equal(t.freshMerchant, false);
  assert.throws(() => parseTarget({ ...base, paramsVersion: 6, freshMerchant: "yes" }, "f"), /freshMerchant/);
  assert.equal(parseTarget({ ...base, paramsVersion: 5, freshMerchant: true }, "f").freshMerchant, false);
});

test("contract IDs and v6 fields are validated", () => {
  assert.throws(() => parseTarget({ ...base, paramsVersion: 5, factory: "GABC" }, "f"), /factory/);
  assert.throws(() => parseTarget({ ...base, paramsVersion: 6, merchants: ["nope"] }, "f"), /merchants/);
  assert.throws(() => parseTarget({ ...base, paramsVersion: 6, max_payment: "-1" }, "f"), /max_payment/);
  assert.throws(() => parseTarget({ ...base, paramsVersion: 5, networkPassphrase: "Public Global Stellar Network ; September 2015" }, "f"), /testnet/);
});

test("--target and --params-version are read from argv", () => {
  const t = targetFromArgs(["--target", join(DEPLOYMENTS, "testnet.v5.json"), "--params-version", "6"], {});
  assert.equal(t.paramsVersion, 6);
  assert.equal(t.channelGuard, base.channelGuard);
  assert.equal(targetFromArgs([], {}).file, DEFAULT_TARGET_FILE);
});

test("--out and --leave-open are read from argv", () => {
  assert.deepEqual(runFlags([]), { leaveOpen: false });
  assert.deepEqual(runFlags(["--target", "x.json", "--out", "r.json", "--leave-open"]), { out: "r.json", leaveOpen: true });
});

test("only a passing run on the default target replaces result-testnet.json", () => {
  const started = "2026-12-22T04:33:36.871Z";
  const v5 = loadTarget();
  assert.equal(resultFile(v5, { leaveOpen: false }, true, started), join(PACKAGE_DIR, "result-testnet.json"));
  // a failed or incomplete run never touches committed files
  assert.equal(resultFile(v5, { leaveOpen: false }, false, started), join(PACKAGE_DIR, "data", "result-incomplete-2026-12-22T04-33-36-871Z.json"));
  assert.equal(resultFile(v5, { out: "elsewhere.json", leaveOpen: false }, false, started).startsWith(join(PACKAGE_DIR, "data")), true);
  // another target gets its own file
  const v6 = { ...v5, file: join(PACKAGE_DIR, "targets", "my-v6.json"), paramsVersion: 6 as const };
  assert.equal(resultFile(v6, { leaveOpen: false }, true, started), join(PACKAGE_DIR, "result-testnet.my-v6.json"));
  assert.equal(resultFile(v6, { out: "/tmp/x.json", leaveOpen: false }, true, started), "/tmp/x.json");
});
