import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { CommitmentSigner, channelAddress, commitmentBytes, verifyVoucher } from "../src/lib/channel.ts";
import { estimateTokens } from "../src/lib/llm.ts";
import * as Ed from "./ed25519-torsion.ts";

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

/** A point of order 8 (with the order-2 point (0, -1), the torsion a cheating payer can add). */
const ORDER_8 = Ed.decode(Buffer.from("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a", "hex"));

test("the test's ed25519 arithmetic signs exactly like the product's signer", () => {
  assert.ok(Ed.eq(Ed.mul(8n, ORDER_8), Ed.IDENTITY) && !Ed.eq(Ed.mul(4n, ORDER_8), Ed.IDENTITY));
  assert.ok(Ed.eq(Ed.mul(2n, Ed.ORDER_2), Ed.IDENTITY));
  const s = CommitmentSigner.random();
  for (const amount of [1n, 32_000n, 500_000n]) {
    const honest = Ed.signWithTorsion(Buffer.from(s.secretHex, "hex"), commitmentBytes(chanA, amount, P));
    assert.equal(honest.toString("hex"), s.sign(chanA, amount, P).sig);
  }
});

// A payer who adds a small-order point T to the nonce point R makes a signature that passes a
// cofactored check but not the channel contract's ed25519 verify_strict (on testnet, close with one
// fails with Error(Crypto, InvalidInput)). A provider that accepted it would stream for free.
test("a torsion-malleated voucher is refused, as the channel contract refuses it", () => {
  const s = CommitmentSigner.random();
  const kp = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(Buffer.from(s.publicHex, "hex")));
  for (const torsion of [Ed.ORDER_2, ORDER_8, Ed.mul(3n, ORDER_8)]) {
    for (const amount of [1_000n, 96_000n, 500_000n]) {
      const msg = commitmentBytes(chanA, amount, P);
      const sig = Ed.signWithTorsion(Buffer.from(s.secretHex, "hex"), msg, torsion);
      // The attack is real: stellar-sdk's cofactored Keypair.verify (the old check) accepts it.
      assert.equal(kp.verify(msg, sig), true);
      assert.equal(verifyVoucher({ channel: chanA, amount, sig: sig.toString("hex") }, s.publicHex, P), false);
      // The honest voucher for the same amount still passes.
      assert.equal(verifyVoucher(s.sign(chanA, amount, P), s.publicHex, P), true);
    }
  }
});

test("a small-order voucher key is refused, whatever the signature", () => {
  let tried = 0;
  for (let j = 1n; j < 8n; j++) {
    const keyPoint = Ed.mul(j, ORDER_8);
    for (let amount = 1n; amount <= 40n; amount++) {
      const sig = Ed.forgeForSmallOrderKey(keyPoint, commitmentBytes(chanA, amount, P));
      if (!sig) continue;
      tried++;
      assert.equal(verifyVoucher({ channel: chanA, amount, sig: sig.toString("hex") }, Ed.encode(keyPoint).toString("hex"), P), false);
    }
  }
  assert.ok(tried > 20);
});

test("malformed vouchers are refused without throwing", () => {
  const s = CommitmentSigner.random();
  const v = s.sign(chanA, 1_000n, P);
  assert.equal(verifyVoucher({ ...v, sig: v.sig.slice(2) }, s.publicHex, P), false);
  assert.equal(verifyVoucher({ ...v, sig: `${v.sig.slice(0, 126)}zz` }, s.publicHex, P), false);
  assert.equal(verifyVoucher(v, s.publicHex.slice(2), P), false);
  // S + L: the same point equation, but a non-canonical scalar, which the host refuses.
  const sig = Buffer.from(v.sig, "hex");
  let n = 0n;
  for (let i = 63; i >= 32; i--) n = (n << 8n) | BigInt(sig[i]!);
  n += Ed.L;
  for (let i = 32; i < 64; i++, n >>= 8n) sig[i] = Number(n & 0xffn);
  assert.equal(verifyVoucher({ ...v, sig: sig.toString("hex") }, s.publicHex, P), false);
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

test("Pepe knows a channel's address before the open is sent", () => {
  // Read from testnet: the open in tx c7d8da1854123f679307e6cd1c8f3c671b78715cb0b7651e1dc69765b8f53774
  // (factory, Pepe's smart account and salt from its arguments) returned this channel.
  const factory = "CAGHXBR44CYEZVJ3NWGDWDWVE5XV3BU3CKQEA2J2H46H2NTRWZHR6HN4";
  const pepe = "CAER4IQ77MFMEAFTNLNFX5T3BOSOTJWGZVUFQ5K5TN6QQVBBHHY3EYWU";
  const salt = Buffer.from("519b30a5303d59859186257a7a417af0ff1ddeefcf6df56e133d44edf9fe2461", "hex");
  assert.equal(channelAddress(factory, pepe, salt, P), "CCO6AXQW24ERNTQLPJDEG6FDCRJQRAQUOJQH3M5XW2DQZDB6B7SFNDHD");
  // Another salt, another network or another account: another address.
  assert.notEqual(channelAddress(factory, pepe, Buffer.alloc(32), P), channelAddress(factory, pepe, salt, P));
  assert.notEqual(channelAddress(factory, pepe, salt, Networks.PUBLIC), channelAddress(factory, pepe, salt, P));
  assert.notEqual(channelAddress(factory, chanA, salt, P), channelAddress(factory, pepe, salt, P));
});

test("the v6 channel the landing shows has the address its factory, account and salt give", () => {
  // Read from testnet tx 6b9b2fc8e599e1382065503adc804ebca57f307a797cb7518eebc33f7c2ccac6 (v6 open,
  // 22 Dec 2026 UTC): the deposit was signed for, and the factory returned, this address.
  // pnpm predict-channel <hash> checks the same against the live record.
  const factory = "CABBADEKVXV2UFXKZ6JAAPF2N4BODO4OY6QROM4IIBZO2RD4YFKJZWP6";
  const pepe = "CCPRJCZO64T7F3NMDBLZ4GNTCF7TS3PS4BZFFOD2KHIGEKF5RXOOITYU";
  const salt = Buffer.from("a2f6f677ef43634e54ac5d8f2bcee0eb0fa536a447cbdf4699adafa5089108fd", "hex");
  assert.equal(channelAddress(factory, pepe, salt, P), "CDL7UVAS26PQX4Y4IXPHRWH4TIMPWNM3MVCIJ2J4GZDUIJF7V5J6VC42");
});
