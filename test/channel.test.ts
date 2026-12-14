import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { CommitmentSigner, commitmentBytes, verifyVoucher } from "../src/lib/channel.ts";
import { estimateTokens } from "../src/lib/llm.ts";

const P = Networks.TESTNET;
const chanA = StrKey.encodeContract(Buffer.alloc(32, 1));
const chanB = StrKey.encodeContract(Buffer.alloc(32, 2));

test("a voucher verifies against the channel's commitment key", () => {
  const s = CommitmentSigner.random();
  const v = s.sign(chanA, 12_345n, P);
  assert.equal(verifyVoucher(v, s.publicHex, P), true);
});

test("changing the amount breaks the signature", () => {
  const s = CommitmentSigner.random();
  const v = s.sign(chanA, 1_000n, P);
  assert.equal(verifyVoucher({ ...v, amount: 9_000n }, s.publicHex, P), false);
});

test("a voucher for one channel is useless on another", () => {
  const s = CommitmentSigner.random();
  const v = s.sign(chanA, 1_000n, P);
  assert.equal(verifyVoucher({ ...v, channel: chanB }, s.publicHex, P), false);
});

test("a voucher for testnet is useless on mainnet", () => {
  const s = CommitmentSigner.random();
  const v = s.sign(chanA, 1_000n, P);
  assert.equal(verifyVoucher(v, s.publicHex, Networks.PUBLIC), false);
});

test("a signature by any other key is rejected", () => {
  const s = CommitmentSigner.random();
  const other = Keypair.random();
  const sig = Buffer.from(other.sign(commitmentBytes(chanA, 1_000n, P))).toString("hex");
  assert.equal(verifyVoucher({ channel: chanA, amount: 1_000n, sig }, s.publicHex, P), false);
});

test("commitment bytes are a sorted ScVal map with the chancmmt domain", () => {
  const b = commitmentBytes(chanA, 7n, P);
  assert.ok(b.includes(Buffer.from("chancmmt")));
  // amount < channel < domain < network, as the contract's prepare_commitment produces
  const at = (k: string) => b.indexOf(Buffer.from(k));
  assert.ok(at("amount") < at("channel") && at("channel") < at("domain") && at("domain") < at("network"));
});

test("signing is fast enough to pay per token", () => {
  const s = CommitmentSigner.random();
  const t0 = performance.now();
  for (let i = 1; i <= 500; i++) s.sign(chanA, BigInt(i) * 1_000n, P);
  const per = (performance.now() - t0) / 500;
  assert.ok(per < 10, `signing took ${per.toFixed(2)} ms per voucher`);
});

test("token estimate is never zero for text and zero for nothing", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("a"), 1);
  assert.equal(estimateTokens("abcdefgh"), 2);
});
