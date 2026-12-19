/** The "Try to break it" box: what it accepts, and that it never sends anything. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import { parseTry, publicActors, type PublicPepe } from "../src/live/try.ts";
import type { Deployment } from "../src/lib/config.ts";

test("the box accepts the three actions and sane numbers, and says what is wrong otherwise", () => {
  assert.deepEqual(parseTry({ action: "open", to: "random", usdc: "0.1", wait: "12" }), { action: "open", to: "random", usdc: 0.1, wait: 12, key: "pinned" });
  assert.equal(parseTry({ action: "open", key: "thief" }).key, "thief");
  assert.throws(() => parseTry({ action: "open", key: "mine" }), /key must be/);
  assert.throws(() => parseTry({ action: "drain" }), /action must be/);
  assert.throws(() => parseTry({ action: "open", to: "Gnope" }), /Stellar address/);
  assert.throws(() => parseTry({ action: "open", usdc: "-1" }), /usdc/);
  assert.throws(() => parseTry({ action: "open", usdc: "1e9" }), /usdc/);
  assert.throws(() => parseTry({ action: "open", wait: "0" }), /wait/);
  assert.throws(() => parseTry({ action: "open", usdc: "abc" }), /usdc/);
});

test("public Pepe only simulates: its Soroban client is a dry run with no secret to sign a transaction", () => {
  const base = { provider: Keypair.random().publicKey(), ed25519Verifier: "CV", networkPassphrase: "Test SDF Network ; September 2015", rpcUrl: "https://rpc.invalid" } as unknown as Deployment;
  const pub = { pepeAccount: "CP", agentRuleId: 1, agentPublicKey: "ab", agentSecretHex: "cd", commitmentPublicKey: "ef", providers: [], dailyLimit: "1", maxRefundWait: 120 } as PublicPepe;
  const { sb, dep } = publicActors(base, pub);
  assert.equal(sb.dryRun, true);
  assert.equal(sb.submitter.canSign(), false);
  assert.equal(dep.pepeAccount, "CP");
});
