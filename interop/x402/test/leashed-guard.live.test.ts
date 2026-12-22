/**
 * Live, read-only test against Stellar testnet (simulations only, nothing is sent).
 * Skipped with X402_OFFLINE=1.
 *
 * Proves that public Pepe's x402 payment is refused by channel-guard itself
 * (contract error #4110 raised by the guard's address) and not by a signature
 * or auth-format problem: the same transfer, signed by the right agent key, is
 * simulated in enforcing mode, and two controls with a wrong key and a wrong
 * rule fail elsewhere, before the guard is ever reached.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { COMMITTED_RESULT_FILE } from "../src/config.ts";
import { guardVerdict } from "../src/guard-codes.ts";
import { leashedTransfer, loadLeash, simulateEnforcing } from "../src/leashed.ts";
import { DEFAULT_LEASH } from "../src/pay-leashed.ts";

const offline = process.env.X402_OFFLINE === "1";
const leash = loadLeash(DEFAULT_LEASH);
// The recipient needs a USDC trustline, or the recording simulation stops in the token (#13).
// This is the testnet merchant of gate A, recorded in result-testnet.json.
const merchant = (JSON.parse(readFileSync(COMMITTED_RESULT_FILE, "utf8")) as { gateA: { merchant: string } }).gateA.merchant;
const amount = 100_000n;

test("public Pepe v5: the x402 transfer is refused by channel-guard with #4110", { skip: offline, timeout: 90_000 }, async () => {
  const signed = await leashedTransfer(leash, merchant, amount);
  const sim = await simulateEnforcing(signed.transaction);
  assert.equal(sim.ok, false);
  assert.match(sim.error ?? "", /Error\(Auth, InvalidAction\)/);
  const verdict = guardVerdict(sim.errors, leash.guard);
  assert.deepEqual(verdict, { byGuard: true, code: 4110, contract: leash.guard, name: "UnexpectedTransfer" });
});

test("control: a wrong agent key fails in the account, never in the guard", { skip: offline, timeout: 90_000 }, async () => {
  const kp = Keypair.random();
  const wrong = { ...leash, agentSecretHex: Buffer.from(kp.rawSecretKey()).toString("hex"), agentPublicHex: Buffer.from(kp.rawPublicKey()).toString("hex") };
  const sim = await simulateEnforcing((await leashedTransfer(wrong, merchant, amount)).transaction);
  assert.equal(sim.ok, false);
  assert.ok(!sim.errors.some((e) => e.contract === leash.guard), `guard should not be reached: ${JSON.stringify(sim.errors)}`);
  // OpenZeppelin stellar-accounts 0.8: UnauthorizedSigner = 3016.
  assert.deepEqual(sim.errors[0], { contract: leash.account, code: 3016 });
});

test("control: the right key on the owner's rule (0) fails in the account, never in the guard", { skip: offline, timeout: 90_000 }, async () => {
  const sim = await simulateEnforcing((await leashedTransfer({ ...leash, ruleId: 0 }, merchant, amount)).transaction);
  assert.equal(sim.ok, false);
  assert.ok(!sim.errors.some((e) => e.contract === leash.guard), `guard should not be reached: ${JSON.stringify(sim.errors)}`);
  // OpenZeppelin stellar-accounts 0.8: UnvalidatedContext = 3002.
  assert.deepEqual(sim.errors[0], { contract: leash.account, code: 3002 });
});
