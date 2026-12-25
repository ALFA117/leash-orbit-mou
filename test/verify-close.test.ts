/**
 * pnpm verify-close, offline: the v6 headline close (7c27ec1b…) and what was read with it from testnet,
 * saved in test/fixtures/v6-close.json. No network at test time.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Account, Keypair, Operation, TransactionBuilder, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { ROOT } from "../src/lib/config.ts";
import { commitmentBytes } from "../src/lib/channel.ts";
import {
  CHANNEL_GUARD_V6_WASM,
  type GuardChoice,
  type RawEvidence,
  checkVoucherLog,
  contractCall,
  parseAskStreams,
  parseUsdc,
  pickGuard,
  usdc,
  verifyClose,
} from "../scripts/verify-close-lib.ts";

const fx = JSON.parse(readFileSync(join(ROOT, "test/fixtures/v6-close.json"), "utf8")) as RawEvidence;
const CLOSE = "7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020";
const CHANNEL = "CDP66VWDSOW4TFYMYRFVWP7WLYI46YNSAOWJW4YSY3HCGKSKCK5QX7RG";
const KEY = "fc24997bd8b82e30fa176f284e7c5a67015c0987b8a58c320c6c55304cabccc5";
const WASM = "0fe19fcaa38ceeab17be98e61a676dfe62b71edfdec09fb2aa628b4fc8124f45";
const GUARD = "CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X";
const ACCOUNT = "CCPRJCZO64T7F3NMDBLZ4GNTCF7TS3PS4BZFFOD2KHIGEKF5RXOOITYU";
const OPTS = { channelWasm: WASM, channelGuard: GUARD, guardWasm: CHANNEL_GUARD_V6_WASM };
const FALLBACK: GuardChoice = { address: GUARD, account: ACCOUNT, ruleId: 1, from: "deployments/testnet.json" };
const failed = (r: ReturnType<typeof verifyClose>) => r.checks.filter((c) => !c.ok).map((c) => c.what);

/** The fixture as fetchEvidence reads it once RPC no longer keeps the two transactions (about 7 days on testnet). */
function afterRetention(channelReadable = true): RawEvidence {
  const { resultMetaXdr: _c, ...close } = fx.close;
  const { resultMetaXdr: _o, ...open } = fx.open!;
  const funder = channelReadable ? ACCOUNT : undefined;
  const g = pickGuard(undefined, CHANNEL, funder, FALLBACK);
  const { guard: _g, channelEntryXdr: _e, contractCommitmentHex: _h, ...rest } = fx;
  return {
    ...rest,
    close,
    open,
    ...(channelReadable ? { channelEntryXdr: fx.channelEntryXdr, contractCommitmentHex: fx.contractCommitmentHex } : {}),
    ...(g ? { guard: { ...fx.guard!, address: g.address, addressFrom: g.from, ruleId: g.ruleId } } : {}),
  };
}

/** A copy of a contract data entry (base64 LedgerEntryData) whose map value has `field` set to `bytes`. */
function withBytesField(entryXdr: string, field: string, bytes: Buffer): string {
  const d = xdr.LedgerEntryData.fromXDR(entryXdr, "base64");
  // stellar-sdk 17 XDR objects are plain fields: contractData.val.map is a list of { key, val }.
  const map = (d as unknown as { contractData: { val: { map: { key: { sym: unknown }; val: xdr.ScVal }[] } } }).contractData.val.map;
  const e = map.find((x) => String(x.key.sym) === field);
  assert.ok(e, `no ${field} in the entry`);
  e.val = xdr.ScVal.scvBytes(bytes);
  return d.toXDR("base64");
}

test("the v6 headline close: the voucher in its arguments is signed by the pinned voucher key", () => {
  assert.equal(fx.close.hash, CLOSE);
  const r = verifyClose(fx, OPTS);
  assert.deepEqual(failed(r), []);
  assert.deepEqual(r.notes, []);
  assert.equal(r.checks.length, 29, `${r.checks.length} checks`);
  assert.equal(r.facts.guard, GUARD);
  assert.equal(r.facts.guardWasm, CHANNEL_GUARD_V6_WASM);
  assert.equal(r.facts.channel, CHANNEL);
  assert.equal(r.facts.amount, 308_000n);
  assert.equal(r.facts.commitmentKey, KEY);
  assert.equal(r.facts.deposit, 5_000_000n);
  assert.equal(r.facts.toProvider, 308_000n);
  assert.equal(r.facts.toFunder, 4_692_000n);
  assert.equal(r.facts.provider, "GDMBJK5KH3BKN6Q2VNONMEXHOQ5E3SBY5QXNV7YW237QUF7XIPK3ITNQ");
  assert.equal(r.facts.funder, "CCPRJCZO64T7F3NMDBLZ4GNTCF7TS3PS4BZFFOD2KHIGEKF5RXOOITYU");
  // The bytes the channel's own prepare_commitment returned on testnet are the ones we rebuild.
  assert.equal(fx.contractCommitmentHex, commitmentBytes(CHANNEL, 308_000n, fx.network).toString("hex"));
  assert.ok(r.lines.some((l) => l.includes("pays for 308 tokens")));
});

test("after RPC retention: the deployed guard is the fallback, and Horizon's balance changes show where the money went", () => {
  // pickGuard: the open's channel_approved event first, the deployed guard only when the funder is the deployed account.
  assert.deepEqual(pickGuard(fx.open!.resultMetaXdr, CHANNEL, ACCOUNT, { ...FALLBACK, address: "other" }), {
    address: GUARD,
    account: ACCOUNT,
    ruleId: 1,
    from: "the open's channel_approved event",
  });
  assert.deepEqual(pickGuard(undefined, CHANNEL, ACCOUNT, FALLBACK), FALLBACK);
  assert.equal(pickGuard(undefined, CHANNEL, "CSOMEONEELSE", FALLBACK), undefined);
  assert.equal(pickGuard(undefined, CHANNEL, undefined, FALLBACK), undefined);

  const r = verifyClose(afterRetention(), OPTS);
  assert.deepEqual(failed(r), []);
  assert.equal(r.checks.length, 24, `${r.checks.length} checks`);
  assert.equal(r.facts.toProvider, 308_000n);
  assert.equal(r.facts.toFunder, 4_692_000n);
  assert.equal(r.facts.guard, GUARD);
  assert.ok(r.checks.some((c) => c.what.startsWith("channel-guard runs the deployed code")));
  assert.ok(r.lines.some((l) => l.includes("Horizon's balance changes")));
  assert.ok(r.notes.some((n) => n.includes("outside RPC retention")));
});

test("after RPC retention with the channel archived: fewer checks, and the notes say channel-guard was not read", () => {
  const r = verifyClose(afterRetention(false), OPTS);
  assert.deepEqual(failed(r), []);
  assert.equal(r.checks.length, 13, `${r.checks.length} checks`);
  assert.equal(r.facts.commitmentKey, KEY);
  assert.ok(r.notes.some((n) => n.startsWith("channel-guard's records were not read")));
  assert.ok(r.notes.some((n) => n.startsWith("the channel's storage was not read")));
});

test("the key channel-guard pins now may change later: a difference is a note, not a failure", () => {
  const paramsXdr = withBytesField(fx.guard!.paramsXdr!, "commitment_key", Buffer.alloc(32, 7));
  const r = verifyClose({ ...fx, guard: { ...fx.guard!, paramsXdr } }, OPTS);
  assert.deepEqual(failed(r), []);
  assert.equal(r.checks.length, 28);
  assert.ok(r.notes.some((n) => n.includes("the owner has changed the voucher key since")));
  // A different key in the guard's record of this channel is a failure.
  const channelInfoXdr = withBytesField(fx.guard!.channelInfoXdr!, "commitment_key", Buffer.alloc(32, 7));
  const bad = verifyClose({ ...fx, guard: { ...fx.guard!, channelInfoXdr } }, OPTS);
  assert.ok(failed(bad).some((w) => w.includes("record of the channel is the same key")));
});

test("channel-guard: an older guard is a note; a guard that runs other code fails", () => {
  const older = verifyClose({ ...fx, guard: { ...fx.guard!, address: CHANNEL } }, OPTS);
  assert.deepEqual(failed(older), []);
  assert.ok(older.notes.some((n) => n.includes("not the deployed one")));
  const r = verifyClose(fx, { ...OPTS, guardWasm: "0".repeat(64) });
  assert.deepEqual(failed(r), [`channel-guard runs the deployed code 00000000… (it runs 34140a6b…)`]);
  // The constant matches what the interop run read from the chain.
  const interop = JSON.parse(readFileSync(join(ROOT, "interop/sak/result-testnet.v6.json"), "utf8"));
  assert.equal(interop.channelGuardWasmHash, CHANNEL_GUARD_V6_WASM);
});

test("money: only the channel's token counts", () => {
  const ev = afterRetention();
  const xlm = { from: CHANNEL, to: "GDRQHQ45KPF2AGF4IKRRUDU66QCZVU4BW5NLT3GYMPQBY7XPKC3EAJ2C", amount: "1.0000000", asset: "native" };
  const r = verifyClose({ ...ev, close: { ...ev.close, balanceChanges: [...ev.close.balanceChanges!, xlm] } }, OPTS);
  assert.deepEqual(failed(r), []);
  assert.equal(r.facts.toFunder, 4_692_000n);
});

test("contractCall reads the call inside a fee bump", () => {
  const call = contractCall(fx.close.envelopeXdr)!;
  const inner = new TransactionBuilder(new Account(call.source, "1"), { fee: "100", networkPassphrase: fx.network })
    .addOperation(Operation.invokeContractFunction({ contract: CHANNEL, function: "close", args: [nativeToScVal(308_000n, { type: "i128" }), xdr.ScVal.scvBytes(Buffer.from(String(call.args[1]), "hex"))] }))
    .setTimeout(0)
    .build();
  const bump = TransactionBuilder.buildFeeBumpTransaction(Keypair.random(), "1000", inner, fx.network);
  assert.deepEqual(contractCall(bump.toEnvelope().toXDR("base64")), call);
});

test("a voucher for another amount fails the signature check, even in a well-formed close", () => {
  const call = contractCall(fx.close.envelopeXdr)!;
  const forged = new TransactionBuilder(new Account(call.source, "1"), { fee: "100", networkPassphrase: fx.network })
    .addOperation(
      Operation.invokeContractFunction({
        contract: CHANNEL,
        function: "close",
        args: [nativeToScVal(309_000n, { type: "i128" }), xdr.ScVal.scvBytes(Buffer.from(String(call.args[1]), "hex"))],
      }),
    )
    .setTimeout(0)
    .build();
  const close = { hash: Buffer.from(forged.hash()).toString("hex"), envelopeXdr: forged.toEnvelope().toXDR("base64") };
  const r = verifyClose({ ...fx, close, contractCommitmentHex: undefined });
  assert.deepEqual(failed(r), [`the signature is a valid ed25519 signature by the voucher key over Commitment {amount: 309000, channel, domain: "chancmmt", network}`]);
});

test("a saved envelope that is not the named transaction is caught", () => {
  const r = verifyClose({ ...fx, close: { ...fx.close, hash: "0".repeat(64) } });
  assert.ok(failed(r).some((w) => w.startsWith("the envelope hashes to the close transaction")));
});

test("a close tied to the wrong open, or with no voucher key on the record, fails", () => {
  const other = { ...fx, open: { ...fx.open!, envelopeXdr: fx.close.envelopeXdr, hash: CLOSE } };
  const r = verifyClose(other);
  assert.ok(failed(r).some((w) => w.includes("factory.open")));
  const noKeys = verifyClose({ network: fx.network, close: fx.close });
  assert.deepEqual(failed(noKeys), ["a voucher key was found on the chain"]);
});

test("the published voucher log ends with the voucher the close cashed", () => {
  const dir = join(ROOT, "docs/evidence/v6-run");
  const log = JSON.parse(readFileSync(join(dir, "vouchers.json"), "utf8"));
  const parsed = parseAskStreams(log.sources.map((f: string) => readFileSync(join(dir, f), "utf8")));
  assert.deepEqual(log.vouchers, parsed.vouchers);
  assert.deepEqual(log.answers, parsed.answers);
  assert.deepEqual(log.info, parsed.info);
  assert.equal(log.closeTx, CLOSE);
  assert.equal(log.channel, CHANNEL);
  assert.equal(parsed.vouchers.length, 231);
  const tokens = parsed.vouchers.reduce((s, v) => s + v.tokens, 0);
  assert.equal(tokens, 308);
  assert.equal(tokens, parsed.answers.reduce((s, a) => s + a.tokens, 0));
  // Each voucher's cumulative amount is the tokens so far times the price, and only ever goes up.
  let sum = 0n;
  for (const v of parsed.vouchers) {
    sum += BigInt(v.tokens) * BigInt(v.price);
    assert.equal(BigInt(v.amount), sum, `voucher ${v.n}`);
  }
  assert.equal(parsed.vouchers.at(-1)!.amount, String(verifyClose(fx).facts.amount));
  // The check pnpm verify-close and pnpm verify-live add: it passes on the real log and fails on a changed one.
  const report = verifyClose(fx, OPTS);
  assert.equal(checkVoucherLog(report, log), true);
  assert.equal(report.checks.at(-1)!.ok, true);
  const changed = verifyClose(fx, OPTS);
  checkVoucherLog(changed, { ...log, vouchers: [...log.vouchers.slice(0, -1), { ...log.vouchers.at(-1), amount: "309000" }] });
  assert.equal(changed.checks.at(-1)!.ok, false);
  assert.equal(checkVoucherLog(verifyClose(fx, OPTS), { ...log, closeTx: "0".repeat(64) }), false);
  const avg = parsed.vouchers.reduce((s, v) => s + v.signMs, 0) / parsed.vouchers.length;
  assert.equal(Math.round(avg * 100) / 100, log.summary.avgSignMs);
  assert.equal(log.summary.avgSignMs, 0.57);
});

test("amount helpers", () => {
  assert.equal(usdc(308_000n), "0.0308");
  assert.equal(usdc(5_000_000n), "0.5");
  assert.equal(usdc(10_000_000n), "1");
  assert.equal(parseUsdc("0.4692000"), 4_692_000n);
  assert.throws(() => parseUsdc("1e5"));
});
