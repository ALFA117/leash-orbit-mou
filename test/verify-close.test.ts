/**
 * pnpm verify-close, offline: the v6 headline close (7c27ec1b…) and what was read with it from testnet,
 * saved in test/fixtures/v6-close.json. No network at test time.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Account, Operation, TransactionBuilder, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { ROOT } from "../src/lib/config.ts";
import { commitmentBytes } from "../src/lib/channel.ts";
import { contractCall, parseAskStreams, parseUsdc, usdc, verifyClose, type RawEvidence } from "../scripts/verify-close-lib.ts";

const fx = JSON.parse(readFileSync(join(ROOT, "test/fixtures/v6-close.json"), "utf8")) as RawEvidence;
const CLOSE = "7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020";
const CHANNEL = "CDP66VWDSOW4TFYMYRFVWP7WLYI46YNSAOWJW4YSY3HCGKSKCK5QX7RG";
const KEY = "fc24997bd8b82e30fa176f284e7c5a67015c0987b8a58c320c6c55304cabccc5";
const WASM = "0fe19fcaa38ceeab17be98e61a676dfe62b71edfdec09fb2aa628b4fc8124f45";
const failed = (r: ReturnType<typeof verifyClose>) => r.checks.filter((c) => !c.ok).map((c) => c.what);

test("the v6 headline close: the voucher in its arguments is signed by the pinned voucher key", () => {
  assert.equal(fx.close.hash, CLOSE);
  const r = verifyClose(fx, { channelWasm: WASM });
  assert.deepEqual(failed(r), []);
  assert.ok(r.checks.length >= 25, `${r.checks.length} checks`);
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

test("after RPC retention: Horizon's balance changes alone still show where the money went", () => {
  const { resultMetaXdr: _c, ...close } = fx.close;
  const { resultMetaXdr: _o, ...open } = fx.open!;
  const r = verifyClose({ ...fx, close, open }, { channelWasm: WASM });
  assert.deepEqual(failed(r), []);
  assert.equal(r.facts.toProvider, 308_000n);
  assert.equal(r.facts.toFunder, 4_692_000n);
  assert.ok(r.lines.some((l) => l.includes("Horizon's balance changes")));
  assert.ok(r.notes.some((n) => n.includes("outside RPC retention")));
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
