/**
 * Our provider's voucher check agrees with the official MPP SDK's own. The SDK's channel server
 * verifies each voucher with verifyStrict (dist/shared/ed25519.js of @stellar/mpp at the pinned
 * commit, the network's rules). That module is not in the package's public exports, so this test
 * loads the built file by path; it runs the SDK's code unmodified. No network.
 *
 *   pnpm test     (needs `pnpm install` at the repo root too: it imports ../../src and ../../test)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Networks, StrKey } from "@stellar/stellar-sdk";
import { verifyStrict } from "./node_modules/@stellar/mpp/dist/shared/ed25519.js";
import { CommitmentSigner, commitmentBytes, verifyVoucher } from "../../src/lib/channel.ts";
import * as Ed from "../../test/ed25519-torsion.ts";

const P = Networks.TESTNET;
const channel = StrKey.encodeContract(Buffer.alloc(32, 7));
const ORDER_8 = Ed.decode(Buffer.from("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a", "hex"));
const sdk = (amount: bigint, sigHex: string, keyHex: string) =>
  verifyStrict(commitmentBytes(channel, amount, P), Buffer.from(sigHex, "hex"), Buffer.from(keyHex, "hex"));
const ours = (amount: bigint, sigHex: string, keyHex: string) => verifyVoucher({ channel, amount, sig: sigHex }, keyHex, P);

test("honest vouchers: the SDK's verifyStrict and our verifyVoucher both accept", () => {
  const s = CommitmentSigner.random();
  for (const amount of [1n, 32_000n, 96_000n, 500_000n]) {
    const v = s.sign(channel, amount, P);
    assert.equal(sdk(amount, v.sig, s.publicHex), true);
    assert.equal(ours(amount, v.sig, s.publicHex), true);
    assert.equal(sdk(amount + 1n, v.sig, s.publicHex), false);
    assert.equal(ours(amount + 1n, v.sig, s.publicHex), false);
  }
});

test("torsion-malleated vouchers: both refuse", () => {
  const s = CommitmentSigner.random();
  for (const torsion of [Ed.ORDER_2, ORDER_8, Ed.mul(5n, ORDER_8)]) {
    for (const amount of [1_000n, 96_000n]) {
      const sig = Ed.signWithTorsion(Buffer.from(s.secretHex, "hex"), commitmentBytes(channel, amount, P), torsion).toString("hex");
      assert.equal(sdk(amount, sig, s.publicHex), false);
      assert.equal(ours(amount, sig, s.publicHex), false);
    }
  }
});

test("forgeries under a small-order voucher key: both refuse", () => {
  let tried = 0;
  for (const j of [1n, 2n, 4n]) {
    const keyPoint = Ed.mul(j, ORDER_8);
    const keyHex = Ed.encode(keyPoint).toString("hex");
    for (let amount = 1n; amount <= 24n; amount++) {
      const sig = Ed.forgeForSmallOrderKey(keyPoint, commitmentBytes(channel, amount, P));
      if (!sig) continue;
      tried++;
      assert.equal(sdk(amount, sig.toString("hex"), keyHex), false);
      assert.equal(ours(amount, sig.toString("hex"), keyHex), false);
    }
  }
  assert.ok(tried > 5);
});
