/**
 * Live, read-only test against Stellar testnet (simulations only, nothing is sent).
 * Skipped with X402_OFFLINE=1.
 *
 * Proves that public Pepe's x402 payment on v5 is refused by channel-guard itself
 * (contract error #4110 raised by the guard's address) and not by a signature
 * or auth-format problem: the same transfer, signed by the right agent key, is
 * simulated in enforcing mode, and two controls with a wrong key and a wrong
 * rule fail elsewhere, before the guard is ever reached. A fourth test captures
 * the transaction the @x402/stellar client itself builds and re-simulates, and
 * shows that it fails in the guard with #4110 too.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, TransactionBuilder, type xdr } from "@stellar/stellar-sdk";
import type { PaymentRequirements } from "@x402/core/types";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { COMMITTED_RESULT_FILE, NETWORK, PASSPHRASE, RPC_URL, USDC_SAC } from "../src/config.ts";
import { guardVerdict } from "../src/guard-codes.ts";
import { entryAddress, leashedSigner, leashedTransfer, loadLeash, simulateEnforcing } from "../src/leashed.ts";
import { recordSimulations } from "../src/rpc-recorder.ts";
import { V5_LEASH } from "../src/pay-leashed.ts";

const offline = process.env.X402_OFFLINE === "1";
const leash = loadLeash(V5_LEASH);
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

test("client path: the transaction @x402/stellar itself builds and re-simulates is refused by channel-guard with #4110", { skip: offline, timeout: 120_000 }, async () => {
  const scheme = new ExactStellarScheme(leashedSigner(leash), { url: RPC_URL });
  const requirements = {
    scheme: "exact",
    network: NETWORK,
    payTo: merchant,
    asset: USDC_SAC,
    amount: amount.toString(),
    maxTimeoutSeconds: 60,
    extra: { areFeesSponsored: true },
  } as PaymentRequirements;
  const run = await recordSimulations(() => scheme.createPaymentPayload(2, requirements));
  assert.ok(run.error, "the client refuses to build the payload");
  assert.match(String((run.error as Error).message), /Error\(Auth, InvalidAction\)/);
  // First simulation: recording mode, before signing. Last one: the client's re-simulation of the signed transaction.
  assert.ok(run.simulated.length >= 2, `expected at least 2 simulations, saw ${run.simulated.length}`);
  const signedXdr = run.simulated[run.simulated.length - 1]!;
  const tx = TransactionBuilder.fromXDR(signedXdr, PASSPHRASE);
  const op = (tx as unknown as { operations: { type: string; auth?: xdr.SorobanAuthorizationEntry[] }[] }).operations[0]!;
  assert.equal(op.type, "invokeHostFunction");
  const entry = (op.auth ?? []).find((e) => entryAddress(e) === leash.account);
  assert.ok(entry, "the client's transaction carries an auth entry for the leashed account");
  const creds = entry.credentials;
  const signature = creds.type === "sorobanCredentialsAddress" ? creds.address.signature : creds.type === "sorobanCredentialsAddressV2" ? creds.addressV2.signature : undefined;
  assert.equal(signature?.type, "scvMap", "that auth entry carries the smart account's AuthPayload signature");
  const sim = await simulateEnforcing(signedXdr);
  assert.equal(sim.ok, false);
  assert.deepEqual(guardVerdict(sim.errors, leash.guard), { byGuard: true, code: 4110, contract: leash.guard, name: "UnexpectedTransfer" });
});
