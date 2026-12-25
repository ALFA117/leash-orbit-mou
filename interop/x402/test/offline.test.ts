/** Offline tests: no network. Config, records, guard codes, the leash file and the smart-account signature. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { Address, Asset, Keypair, Networks, StrKey, hash, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  COMMITTED_RESULT_FILE,
  DATA_DIR,
  DEFAULT_MAX_FEE_STROOPS,
  MAX_FEE_STROOPS,
  PKG_DIR,
  PUBLIC_FACILITATOR,
  REPO_ROOT,
  USDC_CODE,
  USDC_ISSUER,
  USDC_SAC,
  checkPort,
  facilitatorChoice,
  facilitatorLabel,
  maxFeeStroops,
  redact,
  resultFile,
} from "../src/config.ts";
import { GUARD_CODES, codesInText, contractErrors, describeCode, guardVerdict } from "../src/guard-codes.ts";
import { entryAddress, leashedAuthorizeEntry, leashedSigner, loadLeash } from "../src/leashed.ts";
import { DEFAULT_LEASH, V5_LEASH, feeMeasure, leashFile, lostAnswer, matchesExpectation } from "../src/pay-leashed.ts";
import { earlierRuns, recordResult } from "../src/result.ts";
import { findBySignedEntry } from "../src/wallet.ts";

const GUARD = "CCRPOTAZQCY4NLIEPEPE6EIDMZYBB6VFKPOLGPRGANDQWDXJS3TYTGZG";
const ACCOUNT = "CAUV3XJBHG6FWWFWWRCJ6LWJ5MQYHZZ6JRCKQ6IFUWZODXOIVAZYSJX4";
const VERIFIER = "CAXSOQDWO3QIIFZQP5PO5MAPAG2UMIP3XZAGC664JRRLV5BSV6MHJA5W";
const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

test("facilitator choice: public by default, local on request, ports stay in 9100-9199", () => {
  assert.deepEqual(facilitatorChoice(undefined), { kind: "public", url: PUBLIC_FACILITATOR });
  assert.equal(facilitatorChoice("local").kind, "local");
  assert.match(facilitatorLabel(facilitatorChoice("local")), /^local facilitator/);
  assert.deepEqual(facilitatorChoice("https://f.example/"), { kind: "public", url: "https://f.example" });
  assert.throws(() => facilitatorChoice("ftp://x"));
  assert.throws(() => checkPort(8787));
  assert.equal(checkPort(9142), 9142);
});

test("secrets are redacted and never written to result-testnet.json", () => {
  const secret = Keypair.random().secret();
  assert.equal(redact(secret).length, 7);
  const file = join(mkdtempSync(join(tmpdir(), "x402-")), "r.json");
  recordResult("ok", { hash: "abc" }, file);
  assert.equal((JSON.parse(readFileSync(file, "utf8")) as { ok: { hash: string } }).ok.hash, "abc");
  assert.throws(() => recordResult("bad", { leaked: secret }, file), /secret/);
});

test("guard codes cover v5 (4100-4115) and the v6 additions 4116, 4117", () => {
  for (let c = 4100; c <= 4117; c++) assert.ok(GUARD_CODES[c], `missing ${c}`);
  assert.equal(GUARD_CODES[4110], "UnexpectedTransfer");
  assert.equal(GUARD_CODES[4116], "MerchantNotApproved");
  assert.equal(GUARD_CODES[4117], "PaymentTooLarge");
  assert.deepEqual(codesInText("HostError: Error(Contract, #4110) and Error(Contract, #4105)"), [4110, 4105]);
  assert.equal(describeCode(4114), "#4114 Frozen");
});

function errorEvent(contract: string, code: number): xdr.DiagnosticEvent {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: xdr.ContractId.fromXdrObject(StrKey.decodeContract(contract)),
      type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics: [xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(xdr.ScError.sceContract(code))], data: xdr.ScVal.scvVoid() })),
    }),
  });
}

test("contract errors are read innermost first; the verdict names the guard only when the guard raised it", () => {
  const errs = contractErrors([errorEvent(GUARD, 4110), errorEvent(ACCOUNT, 4110), errorEvent(GUARD, 4110)]);
  assert.deepEqual(errs, [
    { contract: GUARD, code: 4110 },
    { contract: ACCOUNT, code: 4110 },
  ]);
  assert.deepEqual(guardVerdict(errs, GUARD), { byGuard: true, code: 4110, contract: GUARD, name: "UnexpectedTransfer" });
  // A signature failure surfaces from the account (e.g. 3016), never from the guard.
  assert.equal(guardVerdict([{ contract: ACCOUNT, code: 3016 }], GUARD).byGuard, false);
  assert.equal(guardVerdict([], GUARD).byGuard, false);
});

function tempLeash(extra: Record<string, unknown> = {}, keyFile = "agent.json", keyText?: string) {
  const dir = mkdtempSync(join(tmpdir(), "leash-"));
  const kp = Keypair.random();
  const secretHex = Buffer.from(kp.rawSecretKey()).toString("hex");
  writeFileSync(join(dir, keyFile), keyText ?? JSON.stringify({ agentSecretHex: secretHex }));
  const file = join(dir, "leash.json");
  writeFileSync(file, JSON.stringify({ label: "t", account: ACCOUNT, ruleId: 1, guard: GUARD, verifier: VERIFIER, agentKeyFile: keyFile, ...extra }));
  return { file, kp, secretHex };
}

test("leash file: agent key from JSON or KEY=value, validated fields, v6 default", () => {
  const { file, kp } = tempLeash();
  const l = loadLeash(file);
  assert.equal(l.agentPublicHex, Buffer.from(kp.rawPublicKey()).toString("hex"));
  assert.equal(l.usdc, USDC);
  const env = tempLeash({}, ".env.agent", `AGENT_SECRET_HEX=${"ab".repeat(32)}\n`);
  assert.equal(loadLeash(env.file).agentSecretHex, "ab".repeat(32));
  assert.throws(() => loadLeash(tempLeash({ account: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF" }).file), /contract/);
  assert.throws(() => loadLeash(tempLeash({ ruleId: "1" }).file), /ruleId/);
  assert.throws(() => loadLeash(tempLeash({ price: "0.01" }).file), /price/);
  assert.throws(() => loadLeash(tempLeash({}, "agent.json", "{}").file), /agent secret/);
  assert.equal(leashFile([], undefined), DEFAULT_LEASH);
  assert.equal(leashFile(["x.json"], "y.json"), "x.json");
  assert.equal(leashFile([], "y.json"), "y.json");
  const v5 = loadLeash(V5_LEASH);
  assert.equal(v5.account, ACCOUNT);
  assert.equal(v5.guard, GUARD);
  assert.deepEqual(v5.expect, { outcome: "refused", code: 4110, name: "UnexpectedTransfer" });
});

test("default leash: public Pepe v6, a published key, a merchant and price its owner approved, expected to settle", () => {
  const pub = JSON.parse(readFileSync(join(REPO_ROOT, "deployments", "public-pepe.json"), "utf8")) as {
    channelGuard: string;
    ed25519Verifier: string;
    usdc: string;
    pepeAccount: string;
    agentRuleId: number;
    agentSecretHex: string;
    merchants: string[];
    maxPayment: string;
  };
  const l = loadLeash(DEFAULT_LEASH);
  assert.equal(l.agentSecretHex, pub.agentSecretHex, "the key comes from the committed file, so a fresh clone needs no key");
  assert.deepEqual([l.account, l.ruleId, l.guard, l.verifier, l.usdc], [pub.pepeAccount, pub.agentRuleId, pub.channelGuard, pub.ed25519Verifier, pub.usdc]);
  assert.ok(l.merchant && pub.merchants.includes(l.merchant), `merchant ${l.merchant} is approved`);
  assert.equal(l.price, "100000");
  assert.ok(BigInt(l.price) <= BigInt(pub.maxPayment));
  assert.deepEqual(l.expect, { outcome: "settled" });
});

// A committed leash that reads a committed key file (deployments/*.json) must sign for the
// account it names. A redeploy that rewrites the key file would otherwise break the live tests only.
test("leash files: a committed key file names the same account and agent key as the leash", () => {
  const dir = join(PKG_DIR, "leash");
  let checked = 0;
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    const cfg = JSON.parse(readFileSync(join(dir, name), "utf8")) as { account: string; agentKeyFile: string };
    const keyFile = resolve(dir, cfg.agentKeyFile);
    if (!keyFile.startsWith(join(REPO_ROOT, "deployments") + sep)) continue;
    const dep = JSON.parse(readFileSync(keyFile, "utf8")) as { pepeAccount: string; agentPublicKey: string };
    assert.equal(dep.pepeAccount, cfg.account, `${name}: ${cfg.agentKeyFile} is for ${dep.pepeAccount}`);
    assert.equal(loadLeash(join(dir, name)).agentPublicHex, dep.agentPublicKey, `${name}: agent key`);
    checked++;
  }
  assert.ok(checked >= 2, "the v5 and v6 public leashes read deployments/public-pepe*.json");
});

function field(name: string, val: xdr.ScVal) {
  return new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val });
}
function asMap(v: xdr.ScVal): xdr.ScMapEntry[] {
  assert.equal(v.type, "scvMap");
  return v.type === "scvMap" ? (v.map ?? []) : [];
}
function asVec(v: xdr.ScVal): xdr.ScVal[] {
  assert.equal(v.type, "scvVec");
  return v.type === "scvVec" ? (v.vec ?? []) : [];
}
function asSym(v: xdr.ScVal): string {
  assert.equal(v.type, "scvSymbol");
  return v.type === "scvSymbol" ? v.sym.toString() : "";
}
function asBytes(v: xdr.ScVal): Buffer {
  return Buffer.from(scValToNative(v) as Uint8Array);
}

test("leashed authorizeEntry: OZ AuthPayload signed by the agent key, through the repo's SDK copy and back", async () => {
  const { file, kp } = tempLeash();
  const leash = loadLeash(file);
  const merchant = Keypair.random().publicKey();
  const invocation = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(USDC).toScAddress(),
        functionName: "transfer",
        args: [nativeToScVal(ACCOUNT, { type: "address" }), nativeToScVal(merchant, { type: "address" }), nativeToScVal(100000n, { type: "i128" })],
      }),
    ),
    subInvocations: [],
  });
  const nonce = 123456789n;
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({ address: new Address(ACCOUNT).toScAddress(), nonce, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() }),
    ),
    rootInvocation: invocation,
  });

  const signed = await leashedAuthorizeEntry(leash)(entry, Keypair.random(), 1000, Networks.TESTNET);
  assert.ok(signed instanceof xdr.SorobanAuthorizationEntry, "comes back as this package's SDK type");
  assert.equal(entryAddress(signed), ACCOUNT);
  const creds = signed.credentials;
  assert.ok(creds.type === "sorobanCredentialsAddress");
  assert.equal(creds.address.signatureExpirationLedger, 1000);

  const byName = new Map(asMap(creds.address.signature).map((e) => [asSym(e.key), e.val]));
  assert.deepEqual(scValToNative(byName.get("context_rule_ids")!), [1]);
  const signers = asMap(byName.get("signers")!);
  assert.equal(signers.length, 1);
  const [kind, verifier, pub] = asVec(signers[0]!.key);
  assert.equal(asSym(kind!), "External");
  assert.equal(Address.fromScVal(verifier!).toString(), VERIFIER);
  assert.deepEqual(asBytes(pub!), Buffer.from(kp.rawPublicKey()));

  // Recompute what the account checks: sha256 of AuthPayload { account, context_rule_ids, signature_payload }.
  const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({ networkId: hash(Buffer.from(Networks.TESTNET)), nonce, signatureExpirationLedger: 1000, invocation }),
  );
  const payload = hash(Buffer.from(preimage.toXdr()));
  const digest = hash(
    Buffer.from(xdr.ScVal.scvMap([
      field("account", new Address(ACCOUNT).toScVal()),
      field("context_rule_ids", xdr.ScVal.scvVec([xdr.ScVal.scvU32(1)])),
      field("signature_payload", xdr.ScVal.scvBytes(payload)),
    ]).toXdr()),
  );
  assert.ok(kp.verify(digest, asBytes(signers[0]!.val)), "ed25519 signature over the auth digest");
});

test("leashed authorizeEntry refuses an entry for another address; the signer is a C-account ClientStellarSigner", async () => {
  const { file } = tempLeash();
  const leash = loadLeash(file);
  const s = leashedSigner(leash);
  assert.equal(s.address, ACCOUNT);
  assert.equal(typeof s.authorizeEntry, "function");
  await assert.rejects(() => s.signAuthEntry("AAAA"), /authorizeEntry/);
  const other = Keypair.random().publicKey();
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({ address: new Address(other).toScAddress(), nonce: 1n, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({ contractAddress: new Address(USDC).toScAddress(), functionName: "transfer", args: [] }),
      ),
      subInvocations: [],
    }),
  });
  await assert.rejects(() => leashedAuthorizeEntry(leash)(entry, Keypair.random(), 1, Networks.TESTNET), /not the leashed account/);
});

test("fee measure and expectations (v5 refusal, v6 outcomes)", () => {
  const notMeasured = feeMeasure({ ok: false, errors: [{ contract: GUARD, code: 4110 }] });
  assert.equal(notMeasured.measured, false);
  assert.equal(notMeasured.ceilingStroops, MAX_FEE_STROOPS);
  assert.equal(feeMeasure({ ok: true, errors: [], minResourceFee: 60000 }, 100_000).underCeiling, true);
  const m = feeMeasure({ ok: true, errors: [], minResourceFee: 60000 });
  assert.deepEqual([m.totalStroops, m.underCeiling], [60100, false]);
  assert.equal(feeMeasure({ ok: true, errors: [], minResourceFee: 20000 }).underCeiling, true);

  const refused = (code: number) => ({ byGuard: true, code, contract: GUARD, name: GUARD_CODES[code] });
  const exp = (code: number) => ({ expect: { outcome: "refused" as const, code, name: GUARD_CODES[code]! } });
  assert.equal(matchesExpectation(exp(4110), false, refused(4110)).ok, true);
  assert.equal(matchesExpectation(exp(4110), true, { byGuard: false }).ok, false);
  assert.equal(matchesExpectation(exp(4116), false, refused(4110)).ok, false);
  for (const c of [4116, 4117, 4105, 4114]) assert.equal(matchesExpectation(exp(c), false, refused(c)).ok, true);
  assert.equal(matchesExpectation({ expect: { outcome: "settled" } }, true, { byGuard: false }).ok, true);
  assert.equal(matchesExpectation({ expect: { outcome: "settled" } }, false, refused(4105)).ok, false);
  // A signature error (not from the guard) never counts as the expected guard refusal.
  assert.equal(matchesExpectation(exp(4110), false, { byGuard: false, code: 3016, contract: ACCOUNT }).ok, false);
});

test("a settlement whose answer was lost is found on Horizon by its signed entry, and never counts as expected", async () => {
  const mine = Buffer.from("my signed entry").toString("base64");
  const envelope = (inner: string) => Buffer.concat([Buffer.from("head"), Buffer.from(inner), Buffer.from("tail")]).toString("base64");
  const pages = [
    [{ hash: "other", successful: true, envelope_xdr: envelope("someone else's entry") }],
    [
      { hash: "other", successful: true, envelope_xdr: envelope("someone else's entry") },
      { hash: "ours", successful: true, envelope_xdr: envelope("my signed entry") },
    ],
  ];
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => Response.json({ _embedded: { records: pages[Math.min(calls++, 1)] } })) as typeof fetch;
  try {
    assert.equal(await findBySignedEntry("GX", mine, 1, 0), undefined, "another payment to the same merchant is not ours");
    calls = 0;
    assert.equal((await findBySignedEntry("GX", mine, 3, 0))?.hash, "ours");
    assert.equal(calls, 2);
    // Horizon down is not "no payment": it must not look like one
    globalThis.fetch = (async () => new Response("busy", { status: 503 })) as typeof fetch;
    await assert.rejects(findBySignedEntry("GX", mine, 2, 0), /did not answer/);
    globalThis.fetch = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
    await assert.rejects(findBySignedEntry("GX", mine, 2, 0), /did not answer/);
  } finally {
    globalThis.fetch = realFetch;
  }
  const settled = lostAnswer({ expect: { outcome: "settled" } }, "ours");
  assert.equal(settled.ok, false);
  assert.match(settled.why, /settled on chain \(ours\).*pays again/);
});

test("a new gate A run keeps the earlier settled runs", () => {
  const file = join(mkdtempSync(join(tmpdir(), "x402-")), "r.json");
  assert.deepEqual(earlierRuns("gateA", file), []);
  recordResult("gateA", { settled: true, date: "d1", facilitator: "f", transaction: "t1", horizon: { fee_charged_stroops: 5 }, setupTransactions: [{ hash: "s" }] }, file);
  const first = earlierRuns("gateA", file);
  assert.deepEqual(first, [{ date: "d1", facilitator: "f", transaction: "t1", fee_charged_stroops: 5, setupTransactions: [{ hash: "s" }] }]);
  recordResult("gateA", { settled: true, date: "d2", facilitator: "f", transaction: "t2", earlierRuns: first }, file);
  assert.deepEqual(earlierRuns("gateA", file).map((r) => r.transaction), ["t2", "t1"]);
  recordResult("gateA", { settled: false, earlierRuns: earlierRuns("gateA", file) }, file);
  assert.deepEqual(earlierRuns("gateA", file).map((r) => r.transaction), ["t2", "t1"]);
});

test("USDC_SAC is the Stellar Asset Contract of USDC:GBBD47IF... on testnet", () => {
  assert.equal(new Asset(USDC_CODE, USDC_ISSUER).contractId(Networks.TESTNET), USDC_SAC);
});

test("X402_MAX_FEE_STROOPS sets the local facilitator's ceiling", () => {
  assert.equal(maxFeeStroops(undefined), DEFAULT_MAX_FEE_STROOPS);
  assert.equal(maxFeeStroops(""), DEFAULT_MAX_FEE_STROOPS);
  assert.equal(maxFeeStroops("100000"), 100_000);
  assert.throws(() => maxFeeStroops("1e5"), /positive integer/);
  assert.throws(() => maxFeeStroops("0"), /positive integer/);
});

test("runs write to data/ by default; the committed record only on request", () => {
  assert.equal(COMMITTED_RESULT_FILE, join(PKG_DIR, "result-testnet.json"));
  assert.equal(resultFile({}, "/d"), join("/d", "result-testnet.json"));
  assert.equal(resultFile({ X402_RECORD: "1" }, "/d"), COMMITTED_RESULT_FILE);
  assert.equal(resultFile({ X402_RECORD: "1", X402_RESULT_FILE: "/x.json" }, "/d"), "/x.json");
  assert.notEqual(resultFile({}), COMMITTED_RESULT_FILE);
  assert.equal(resultFile({}), join(DATA_DIR, "result-testnet.json"));
});

test("leash file: a settled expectation needs an explicit approved merchant", () => {
  const merchant = Keypair.random().publicKey();
  assert.throws(() => loadLeash(tempLeash({ expect: { outcome: "settled" } }).file), /explicit merchant/);
  assert.equal(loadLeash(tempLeash({ expect: { outcome: "settled" }, merchant }).file).merchant, merchant);
  assert.throws(() => loadLeash(tempLeash({ merchant: "not-an-address" }).file), /merchant/);
  // A refusal does not depend on which merchant is paid on v5, so it may use the default.
  assert.equal(loadLeash(tempLeash({ expect: { outcome: "refused", code: 4110, name: "UnexpectedTransfer" } }).file).merchant, undefined);
});
