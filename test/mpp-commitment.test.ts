/**
 * Pepe's vouchers are the official Stellar MPP SDK's channel vouchers: same commitment bytes, same
 * credential payload. That is why the SDK's client and server can pay and close a channel Pepe
 * opened under channel-guard (interop/mpp). No network, no extra dependency.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, randomBytes, verify as cryptoVerify } from "node:crypto";
import { Address, Keypair, Networks, StrKey, hash, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { CommitmentSigner, commitmentBytes, verifyVoucher, type Voucher } from "../src/lib/channel.ts";
import * as Ed from "./ed25519-torsion.ts";

// ---------------------------------------------------------------------------------------------
// Vendored from the Stellar MPP SDK, github.com/stellar/stellar-mpp-sdk at commit 59a6c8d (main):
//   https://github.com/stellar/stellar-mpp-sdk/blob/59a6c8d9d0e46db58bc2e3cdbbd2332fbf3756b1/sdk/src/channel/commitment.ts
//   https://github.com/stellar/stellar-mpp-sdk/blob/59a6c8d9d0e46db58bc2e3cdbbd2332fbf3756b1/sdk/src/constants.ts
// MIT License, as the SDK's package.json and README declare (the repository has no LICENSE file
// with a copyright line), by the stellar-mpp-sdk authors. Code unchanged; quotes and semicolons
// follow this repo's style.
const NETWORK_PASSPHRASE = {
  "stellar:pubnet": Networks.PUBLIC,
  "stellar:testnet": Networks.TESTNET,
} as const;
type NetworkId = keyof typeof NETWORK_PASSPHRASE;
const COMMITMENT_DOMAIN = "chancmmt";
interface ExpectedCommitment {
  channel: string;
  amount: bigint;
  network: NetworkId;
}
function buildCommitmentMessage(expected: ExpectedCommitment): Uint8Array {
  const networkId = hash(Buffer.from(NETWORK_PASSPHRASE[expected.network]));
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: nativeToScVal("amount", { type: "symbol" }),
      val: nativeToScVal(expected.amount, { type: "i128" }),
    }),
    new xdr.ScMapEntry({
      key: nativeToScVal("channel", { type: "symbol" }),
      val: new Address(expected.channel).toScVal(),
    }),
    new xdr.ScMapEntry({
      key: nativeToScVal("domain", { type: "symbol" }),
      val: nativeToScVal(COMMITMENT_DOMAIN, { type: "symbol" }),
    }),
    new xdr.ScMapEntry({
      key: nativeToScVal("network", { type: "symbol" }),
      val: xdr.ScVal.scvBytes(networkId),
    }),
  ]).toXdr();
}
// The voucher payload of the SDK's channel method (sdk/src/channel/Methods.ts, a zod schema there):
//   { action: "voucher", amount: /^\d+$/, signature: /^[0-9a-f]{128}$/i }
// ---------------------------------------------------------------------------------------------

// The helpers below document the wire format; they are not product code. The recorded-credential
// test at the end ties them to a header the SDK's own client sent: decoding it and encoding it back
// gives the same bytes.

/** What the SDK's client puts in a credential and its server reads back. */
interface MppVoucherPayload {
  action: "voucher";
  amount: string;
  signature: string;
}

function isMppVoucherPayload(p: unknown): p is MppVoucherPayload {
  const o = p as Partial<MppVoucherPayload> | null;
  return (
    typeof o === "object" &&
    o !== null &&
    o.action === "voucher" &&
    typeof o.amount === "string" &&
    /^\d+$/.test(o.amount) &&
    typeof o.signature === "string" &&
    /^[0-9a-f]{128}$/i.test(o.signature)
  );
}

const toMppPayload = (v: Voucher): MppVoucherPayload => ({ action: "voucher", amount: v.amount.toString(), signature: v.sig });
const fromMppPayload = (channel: string, p: MppVoucherPayload): Voucher => ({ channel, amount: BigInt(p.amount), sig: p.signature.toLowerCase() });

/**
 * The HTTP Payment credential as mppx 0.13 writes it (Credential.serialize): `Payment ` and the
 * unpadded base64url of {challenge, payload}, where challenge.request is itself base64url JSON.
 */
interface Credential {
  challenge: { id: string; method: string; intent: string; realm: string; request: string; [k: string]: unknown };
  payload: unknown;
}
const encodeCredential = (c: Credential) => `Payment ${Buffer.from(JSON.stringify(c)).toString("base64url")}`;
function decodeCredential(header: string): Credential {
  const m = /^Payment\s+([A-Za-z0-9_-]+)$/i.exec(header);
  if (!m?.[1]) throw new Error("not a Payment credential");
  return JSON.parse(Buffer.from(m[1], "base64url").toString("utf8")) as Credential;
}
const decodeRequest = (r: string) =>
  JSON.parse(Buffer.from(r, "base64url").toString("utf8")) as { amount: string; channel: string; methodDetails?: { cumulativeAmount?: string; network?: string } };

/**
 * A cofactorless ed25519 check (OpenSSL through node:crypto). The SDK's server verifies vouchers
 * with its own verifyStrict (sdk/src/shared/ed25519.ts at 59a6c8d), which also refuses
 * small-order points; `pnpm test` in interop/mpp runs that exact SDK function against our
 * verifyVoucher. Unlike stellar-sdk's Keypair.verify (cofactored), both refuse torsion-malleated
 * signatures, as the channel contract does.
 */
function strictVerify(message: Uint8Array, sigHex: string, publicHex: string): boolean {
  const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicHex, "hex")]), format: "der", type: "spki" });
  return cryptoVerify(null, message, key, Buffer.from(sigHex, "hex"));
}

const contract = () => StrKey.encodeContract(randomBytes(32));
const I128_MAX = 2n ** 127n - 1n;

test("our commitment bytes are the MPP SDK's, byte for byte", () => {
  const amounts = [0n, 1n, 1_000n, 32_000n, 96_000n, 500_000n, 10_000_000n, 2n ** 63n - 1n, 2n ** 64n, I128_MAX];
  const channels = ["CADWJS4ITHBCK3BWCTFL6PWN6YDMXIHF5FLG4CQST3MGTXGXBSFPTHD6", contract(), contract()];
  for (const network of ["stellar:testnet", "stellar:pubnet"] as const) {
    for (const channel of channels) {
      for (const amount of amounts) {
        const ours = commitmentBytes(channel, amount, NETWORK_PASSPHRASE[network]);
        const sdk = Buffer.from(buildCommitmentMessage({ channel, amount, network }));
        assert.deepEqual(ours, sdk, `${network} ${channel} ${amount}`);
      }
    }
  }
});

test("a voucher from Pepe's signer travels as an MPP channel credential and passes a strict check", () => {
  const signer = CommitmentSigner.random();
  const channel = contract();
  const voucher = signer.sign(channel, 96_000n, Networks.TESTNET);

  const payload = toMppPayload(voucher);
  assert.ok(isMppVoucherPayload(payload));
  const request = Buffer.from(JSON.stringify({ amount: "32000", channel, methodDetails: { cumulativeAmount: "64000", network: "stellar:testnet" } })).toString("base64url");
  const header = encodeCredential({ challenge: { id: "test", method: "stellar", intent: "channel", realm: "test", request }, payload });

  const back = decodeCredential(header);
  assert.ok(isMppVoucherPayload(back.payload));
  assert.deepEqual(back.payload, payload);
  const got = fromMppPayload(decodeRequest(back.challenge.request).channel, back.payload);
  assert.deepEqual(got, voucher);
  // Our provider accepts it, and so does a strict check over the SDK's message with the same key.
  assert.equal(verifyVoucher(got, signer.publicHex, Networks.TESTNET), true);
  const message = Buffer.from(buildCommitmentMessage({ channel, amount: got.amount, network: "stellar:testnet" }));
  assert.equal(strictVerify(message, got.sig, signer.publicHex), true);
  // A payload that claims more than was signed fails both.
  assert.equal(verifyVoucher({ ...got, amount: got.amount + 1n }, signer.publicHex, Networks.TESTNET), false);
  const more = Buffer.from(buildCommitmentMessage({ channel, amount: got.amount + 1n, network: "stellar:testnet" }));
  assert.equal(strictVerify(more, got.sig, signer.publicHex), false);
});

test("a torsion-malleated voucher has the MPP shape but is refused by our provider and a strict check", () => {
  const signer = CommitmentSigner.random();
  const channel = contract();
  const message = Buffer.from(buildCommitmentMessage({ channel, amount: 96_000n, network: "stellar:testnet" }));
  // (0, -1) added to the nonce point: valid for a cofactored check, not for the network.
  const sig = Ed.signWithTorsion(Buffer.from(signer.secretHex, "hex"), message, Ed.ORDER_2).toString("hex");
  const payload = toMppPayload({ channel, amount: 96_000n, sig });
  assert.ok(isMppVoucherPayload(payload));
  const key = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(Buffer.from(signer.publicHex, "hex")));
  assert.equal(key.verify(message, Buffer.from(sig, "hex")), true, "stellar-sdk's cofactored verify accepts it");
  assert.equal(strictVerify(message, sig, signer.publicHex), false);
  assert.equal(verifyVoucher(fromMppPayload(channel, payload), signer.publicHex, Networks.TESTNET), false);
});

/**
 * Recorded on testnet on 2026-12-19 by `pnpm start` in interop/mpp (docs/MPP-INTEROP.md): the third
 * credential the SDK's own channel client sent, as the SDK's server received it. The voucher pays
 * 96000 base units on channel CADWJS4I…, opened by Pepe under channel-guard (tx 4f543596…), and the
 * SDK's close used it on-chain (tx df7a9efa…). Public data: the channel is closed and empty.
 */
const RECORDED = {
  header:
    "Payment eyJjaGFsbGVuZ2UiOnsiZGVzY3JpcHRpb24iOiJPbmUgYW5zd2VyIG9mIGF0IG1vc3QgMzIgdG9rZW5zIGZyb20gUHJvdmlkZXIgQSIsImV4cGlyZXMiOiIyMDI2LTEyLTE5VDExOjM4OjQ0LjYzMVoiLCJpZCI6ImhIYVR4YjBqeEhLZk15eEJDZDUtUVhsLVNIZ3NMcGhXWjNYZHJDNTNXQW8iLCJpbnRlbnQiOiJjaGFubmVsIiwibWV0aG9kIjoic3RlbGxhciIsInJlYWxtIjoiMTI3LjAuMC4xIiwib3BhcXVlIjoiZXlKZmJYQndlRjl1YjI1alpTSTZJakI0WW1VME5HVmlZV1JrWVdFNU5XVTVZMlEwTkdFMlpUSXpZemxqWlRsak56a3dOemN3T1RObVpEUXhOalZqTW1RME1qazJPVFV6TURBM016UTBaVE00TkNKOSIsInJlcXVlc3QiOiJleUpoYlc5MWJuUWlPaUl6TWpBd01DSXNJbU5vWVc1dVpXd2lPaUpEUVVSWFNsTTBTVlJJUWtOTE0wSlhRMVJHVERaUVYwNDJXVVJOV0VsSVJqVkdURWMwUTFGVFZETk5SMVJZUjFoQ1UwWlFWRWhFTmlJc0ltMWxkR2h2WkVSbGRHRnBiSE1pT25zaVkzVnRkV3hoZEdsMlpVRnRiM1Z1ZENJNklqWTBNREF3SWl3aWJtVjBkMjl5YXlJNkluTjBaV3hzWVhJNmRHVnpkRzVsZENJc0luSmxabVZ5Wlc1alpTSTZJakEwWm1Wa05XUmxMVEl6WW1VdE5HUmpOQzFpT0dFMkxXRTJPR05tTW1Nek9EVXhOQ0o5ZlEifSwicGF5bG9hZCI6eyJhY3Rpb24iOiJ2b3VjaGVyIiwiYW1vdW50IjoiOTYwMDAiLCJzaWduYXR1cmUiOiIxNDFlYmY4ZjY3MjFkMzE0NGViYTQ0M2MxMTgxNGFmYTE1Y2QxNzJjOGIwNGExNjNhNGFlNDExMDAwYTM1NzU1MTQxOWU1NWNjYjI4ZjViMmRiYzU4MDEwNzIxYmNhZWViOTRmMjc4MTM0ZGNkZjE5Mjg2YzE1ZGNkYzg4YzkwNiJ9fQ",
  channel: "CADWJS4ITHBCK3BWCTFL6PWN6YDMXIHF5FLG4CQST3MGTXGXBSFPTHD6",
  /** The voucher key channel-guard v5 pins for Pepe (commitmentPublicKey in deployments/testnet.json). */
  commitmentPublicKey: "675af284d335518728e69198ce12aba9e51594a88ce8515388b88b3ccc03de55",
};

test("a credential the official SDK client sent on testnet decodes and verifies with our code", () => {
  const cred = decodeCredential(RECORDED.header);
  // The format helpers above match mppx's: same key order, unpadded base64url, nested request.
  assert.equal(encodeCredential(cred), RECORDED.header);
  assert.equal(Buffer.from(JSON.stringify(decodeRequest(cred.challenge.request))).toString("base64url"), cred.challenge.request);
  assert.throws(() => decodeCredential(`Bearer ${Buffer.from("{}").toString("base64url")}`));
  assert.equal(cred.challenge.method, "stellar");
  assert.equal(cred.challenge.intent, "channel");
  const request = decodeRequest(cred.challenge.request);
  assert.equal(request.channel, RECORDED.channel);
  assert.equal(request.methodDetails?.network, "stellar:testnet");
  assert.ok(isMppVoucherPayload(cred.payload));
  // Cumulative: what was already paid plus this request's price.
  assert.equal(BigInt(cred.payload.amount), BigInt(request.methodDetails?.cumulativeAmount ?? "0") + BigInt(request.amount));

  const voucher = fromMppPayload(request.channel, cred.payload);
  assert.equal(voucher.amount, 96_000n);
  assert.equal(verifyVoucher(voucher, RECORDED.commitmentPublicKey, Networks.TESTNET), true);
  const message = Buffer.from(buildCommitmentMessage({ channel: request.channel, amount: voucher.amount, network: "stellar:testnet" }));
  assert.equal(strictVerify(message, voucher.sig, RECORDED.commitmentPublicKey), true);
  assert.equal(verifyVoucher(voucher, RECORDED.commitmentPublicKey, Networks.PUBLIC), false);
  assert.equal(verifyVoucher({ ...voucher, channel: contract() }, RECORDED.commitmentPublicKey, Networks.TESTNET), false);
});
