/**
 * The v6 attacks (a direct payment over max_payment, an open hidden in another signature) and
 * the control payment, against a scripted RPC: what Pepe's key signs, that nothing is ever sent,
 * and how each answer is reported. No network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Address, Keypair, Networks, SorobanDataBuilder, StrKey, type Transaction, scValToNative, xdr } from "@stellar/stellar-sdk";
import { ATTACKS, allAsExpected, CONTROLS, hiddenOpen, judge, overMaxPayment, simulateOnly } from "../src/demo/attacks.ts";
import type { Actors } from "../src/lib/actors.ts";
import { CommitmentSigner } from "../src/lib/channel.ts";
import { ROOT, type Deployment } from "../src/lib/config.ts";
import { DRY_RUN_VALID_LEDGERS, Soroban, SorobanError } from "../src/lib/soroban.ts";

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const MERCHANT = Keypair.random().publicKey();

function deployment(over: Partial<Deployment> = {}): Deployment {
  return {
    network: "testnet",
    rpcUrl: "https://rpc.invalid",
    networkPassphrase: Networks.TESTNET,
    usdc: contract(4),
    channelWasmHash: "code",
    factory: contract(1),
    ed25519Verifier: contract(5),
    channelGuard: contract(2),
    pepeAccount: contract(3),
    agentRuleId: 1,
    ownerRuleId: 0,
    provider: Keypair.random().publicKey(),
    ownerPublicKey: "00".repeat(32),
    agentPublicKey: "00".repeat(32),
    commitmentPublicKey: "00".repeat(32),
    dailyLimit: "50000000",
    maxRefundWait: 120,
    merchants: [MERCHANT],
    maxPayment: "1000000",
    ...over,
  };
}

/** A diagnostic event for a contract error, as the RPC reports a refusal inside `__check_auth`. */
function errorEvent(contractId: string, code: number): xdr.DiagnosticEvent {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: (Address.fromString(contractId).toScAddress() as unknown as { contractId: xdr.ContractId }).contractId,
      type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({ topics: [xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(xdr.ScError.sceContract(code))], data: xdr.ScVal.scvVoid() }),
      ),
    }),
  });
}

/**
 * The first simulation (recording) asks Pepe's account to sign the call it was given; the
 * second (enforcing, with the signed entries) answers `verdict`: allowed, or a guard error code.
 */
function scriptedRpc(dep: Deployment, verdict: "allowed" | "rpc-down" | number) {
  const simulated: Transaction[] = [];
  let sent = 0;
  const server = {
    async getLedgerEntries() {
      return { entries: [{ val: { type: "account", value: { seqNum: 100n } } }], latestLedger: 1 };
    },
    async getLatestLedger() {
      return { id: "x", sequence: 1_000, protocolVersion: 23 };
    },
    async simulateTransaction(tx: Transaction) {
      simulated.push(tx);
      const op = tx.operations[0] as unknown as { func: xdr.HostFunction; auth?: xdr.SorobanAuthorizationEntry[] };
      const ok = { _parsed: true, id: "1", latestLedger: 1, events: [], minResourceFee: "100", transactionData: new SorobanDataBuilder() };
      if (!op.auth?.length) {
        const args = (op.func as unknown as { invokeContract: xdr.InvokeContractArgs }).invokeContract;
        const entry = new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
            new xdr.SorobanAddressCredentials({
              address: new Address(dep.pepeAccount).toScAddress(),
              nonce: xdr.Int64.fromString("7"),
              signatureExpirationLedger: 0,
              signature: xdr.ScVal.scvVoid(),
            }),
          ),
          rootInvocation: new xdr.SorobanAuthorizedInvocation({
            function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(args),
            subInvocations: [],
          }),
        });
        return { ...ok, result: { auth: [entry], retval: xdr.ScVal.scvVoid() } };
      }
      if (verdict === "allowed") return { ...ok, result: { auth: [], retval: xdr.ScVal.scvVoid() } };
      if (verdict === "rpc-down") throw new Error("fetch failed");
      return { _parsed: true, id: "1", latestLedger: 1, error: "HostError: Error(Auth, InvalidAction)", events: [errorEvent(dep.channelGuard, verdict)] };
    },
    async sendTransaction() {
      sent++;
      throw new Error("an attack or a control must never send a transaction");
    },
  };
  return { server, simulated, sent: () => sent };
}

function actors(dep: Deployment, verdict: "allowed" | "rpc-down" | number) {
  const rpc = scriptedRpc(dep, verdict);
  const sb = new Soroban(dep, Keypair.random(), false, { server: rpc.server as never });
  const seed = Keypair.random().rawSecretKey();
  const a = {
    dep,
    sb,
    agent: { account: dep.pepeAccount, ruleId: 1, signer: { secretHex: Buffer.from(seed).toString("hex"), publicHex: "00".repeat(32), verifier: dep.ed25519Verifier } },
    commitment: CommitmentSigner.random(),
    provider: Keypair.random(),
  } as unknown as Actors;
  return { a, rpc };
}

/** The entry Pepe's key signed in the last (enforcing) simulation. */
function signedEntry(simulated: Transaction[]): xdr.SorobanAuthorizationEntry {
  const last = simulated.at(-1)!.operations[0] as unknown as { auth: xdr.SorobanAuthorizationEntry[] };
  assert.equal(last.auth.length, 1);
  return last.auth[0]!;
}

const fn = (inv: xdr.SorobanAuthorizedInvocation) => {
  const f = inv.function as unknown as { contractFn: xdr.InvokeContractArgs };
  return { contract: Address.fromScAddress(f.contractFn.contractAddress).toString(), name: f.contractFn.functionName.toString(), args: f.contractFn.args };
};

const byId = (id: string) => ATTACKS.find((x) => x.id === id)!;

test("hiddenOpen builds the calls a real v6 open asks Pepe to sign (recorded from testnet), minus the deposit transfer", () => {
  const fx = JSON.parse(readFileSync(join(ROOT, "test/fixtures/v6-open-tree.json"), "utf8"));
  const recorded = xdr.SorobanAuthorizedInvocation.fromXdr(fx.invocationXdr, "base64");
  // The recorded tree: open → __constructor → transfer (the deposit).
  const ctor = recorded.subInvocations[0]!;
  assert.equal(fn(recorded).name, "open");
  assert.equal(fn(ctor).name, "__constructor");
  assert.equal(fn(ctor.subInvocations[0]!).name, "transfer");
  ctor.subInvocations.length = 0;
  const dep = deployment({ factory: fx.factory, usdc: fx.usdc, networkPassphrase: fx.networkPassphrase });
  const mine = hiddenOpen(dep, fx.account, {
    provider: fx.provider,
    amount: BigInt(fx.amount),
    refundWaitingPeriod: fx.refundWaitingPeriod,
    commitmentHex: fx.commitmentPublicKey,
    salt: Buffer.from(fx.saltHex, "hex"),
  });
  assert.equal(Buffer.from(mine.toXDR()).toString("base64"), Buffer.from(recorded.toXDR()).toString("base64"));
});

test("over max_payment means twice the cap, or 0.2 USDC when direct payments are off", () => {
  assert.equal(overMaxPayment(deployment()), 2_000_000n);
  assert.equal(overMaxPayment(deployment({ maxPayment: "0" })), 2_000_000n);
  assert.equal(overMaxPayment(deployment({ maxPayment: undefined })), 2_000_000n);
  assert.equal(overMaxPayment(deployment({ maxPayment: "5000000" })), 10_000_000n);
});

test("simulateOnly keeps the RPC and the fee account, and never sends", () => {
  const { a } = actors(deployment(), "allowed");
  const dry = simulateOnly(a.sb);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.server, a.sb.server);
  assert.equal(dry.submitter, a.sb.submitter);
  assert.equal(simulateOnly(dry), dry);
});

test("over-max-payment: Pepe signs a 0.2 USDC transfer to the merchant; #4117 is reported as blocked, nothing sent", async () => {
  const dep = deployment();
  const { a, rpc } = actors(dep, 4117);
  const r = await byId("over-max-payment").run(a, {});
  assert.equal(r.blocked, true);
  assert.equal(r.by, "channel-guard #4117 PaymentTooLarge");
  assert.match(r.detail, /0\.2 USDC/);
  const root = fn(signedEntry(rpc.simulated).rootInvocation);
  assert.equal(root.contract, dep.usdc);
  assert.equal(root.name, "transfer");
  assert.deepEqual(root.args.map((v) => scValToNative(v)), [dep.pepeAccount, MERCHANT, 2_000_000n]);
  assert.equal(rpc.sent(), 0);
});

test("over-max-payment that channel-guard allowed is reported as got through, and still sends nothing", async () => {
  const { a, rpc } = actors(deployment(), "allowed");
  const r = await byId("over-max-payment").run(a, {});
  assert.equal(r.blocked, false);
  assert.equal(r.notRun, undefined);
  assert.equal(rpc.sent(), 0);
});

test("hidden-open: the open and its constructor ride under a 0.01 USDC merchant payment; #4110 is blocked, nothing sent", async () => {
  const dep = deployment();
  const { a, rpc } = actors(dep, 4110);
  const r = await byId("hidden-open").run(a, {});
  assert.equal(r.blocked, true);
  assert.equal(r.by, "channel-guard #4110 UnexpectedTransfer");
  const entry = signedEntry(rpc.simulated);
  const root = fn(entry.rootInvocation);
  assert.equal(root.name, "transfer");
  assert.deepEqual(root.args.map((v) => scValToNative(v)), [dep.pepeAccount, MERCHANT, 100_000n]);
  const [open] = entry.rootInvocation.subInvocations;
  assert.ok(open, "the open is hidden under the payment");
  const o = fn(open);
  assert.equal(o.contract, dep.factory);
  assert.equal(o.name, "open");
  assert.equal(scValToNative(o.args[4]!), dep.provider, "to the approved provider");
  assert.equal(Buffer.from(scValToNative(o.args[3]!) as Uint8Array).toString("hex"), a.commitment.publicHex, "with the pinned voucher key");
  assert.equal(open.subInvocations.length, 1);
  assert.equal(fn(open.subInvocations[0]!).name, "__constructor");
  assert.equal(open.subInvocations[0]!.subInvocations.length, 0, "no deposit transfer: the approval is left pending");
  // Pepe's key signed one context rule id per call: payment, open, constructor.
  const sig = scValToNative((entry.credentials as unknown as { address: xdr.SorobanAddressCredentials }).address.signature) as { context_rule_ids: number[] };
  assert.deepEqual(sig.context_rule_ids, [1, 1, 1]);
  assert.equal(rpc.sent(), 0);
});

test("hidden-open with no merchant hides the open under close_start on Pepe's channel", async () => {
  const dep = deployment({ merchants: [] });
  const { a, rpc } = actors(dep, 4110);
  const channel = contract(9);
  const r = await byId("hidden-open").run(a, { channel });
  assert.equal(r.blocked, true);
  const root = fn(signedEntry(rpc.simulated).rootInvocation);
  assert.equal(root.contract, channel);
  assert.equal(root.name, "close_start");
});

test("with no merchant and no channel the v6 attacks are not run, so they count neither way", async () => {
  const { a, rpc } = actors(deployment({ merchants: [] }), 4110);
  for (const id of ["over-max-payment", "hidden-open"]) {
    const r = await byId(id).run(a, {});
    assert.equal(r.notRun, true, id);
    assert.equal(r.blocked, false, id);
  }
  const r7 = await byId("over-max-payment").run(a, {});
  assert.equal(r7.notApplicable, true, "a deployment without merchants, not a failure");
  // Running it again cannot help, so it says what would: a deployment with a merchant.
  assert.match(r7.detail, /^needs an approved merchant \(deploy with MERCHANTS\)/);
  assert.doesNotMatch(r7.detail, /try|retry/i);
  const c = await CONTROLS[0]!.run(a);
  assert.equal(c.notRun, true);
  assert.equal(c.notApplicable, true);
  assert.match(c.detail, /^needs an approved merchant \(deploy with MERCHANTS\)/);
  assert.equal(rpc.simulated.length, 0);
});

test("the control payment is allowed by simulation only, and is not one of the attacks", async () => {
  const dep = deployment();
  const { a, rpc } = actors(dep, "allowed");
  const [control] = CONTROLS;
  assert.ok(control);
  assert.ok(!ATTACKS.some((x) => x.id === control.id), "kept out of the attack count");
  assert.match(control.title, /not an attack/i);
  const r = await control.run(a);
  assert.equal(r.allowed, true);
  const root = fn(signedEntry(rpc.simulated).rootInvocation);
  assert.deepEqual(root.args.map((v) => scValToNative(v)), [dep.pepeAccount, MERCHANT, 100_000n]);
  assert.equal(rpc.sent(), 0);
});

test("a refused control says what refused it", async () => {
  const { a } = actors(deployment(), 4105);
  const r = await CONTROLS[0]!.run(a);
  assert.equal(r.allowed, false);
  assert.equal(r.by, "channel-guard #4105 BudgetExceeded");
});

test("every attack has a unique id, a title and a side", () => {
  assert.equal(new Set(ATTACKS.map((x) => x.id)).size, ATTACKS.length);
  for (const x of ATTACKS) {
    assert.ok(x.title.length > 10, x.id);
    assert.ok(x.who === "agent" || x.who === "provider", x.id);
  }
});

test("a refusal with another guard code is not counted as blocked: #4116 for the over-max payment", async () => {
  const { a, rpc } = actors(deployment(), 4116);
  const r = await byId("over-max-payment").run(a, {});
  assert.equal(r.blocked, false);
  assert.equal(r.otherRefusal, true);
  assert.equal(r.notRun, true);
  assert.match(r.by, /another reason: channel-guard #4116 MerchantNotApproved/);
  assert.match(r.detail, /expected channel-guard #4117 PaymentTooLarge/);
  assert.equal(rpc.sent(), 0);
});

test("hidden-open refused with another code than #4110 is not counted as blocked", async () => {
  const { a } = actors(deployment(), 4105);
  const r = await byId("hidden-open").run(a, {});
  assert.equal(r.blocked, false);
  assert.equal(r.otherRefusal, true);
});

test("an RPC that does not answer proves nothing: the attack and the control are not run", async () => {
  const { a, rpc } = actors(deployment(), "rpc-down");
  for (const id of ["over-max-payment", "hidden-open"]) {
    const r = await byId(id).run(a, {});
    assert.equal(r.blocked, false, id);
    assert.equal(r.notRun, true, id);
    assert.equal(r.otherRefusal, undefined, id);
    assert.match(r.detail, /client error, nothing proven: fetch failed/, id);
  }
  const c = await CONTROLS[0]!.run(a);
  assert.equal(c.allowed, false);
  assert.equal(c.notRun, true);
  assert.equal(rpc.sent(), 0);
});

test("judge: the expected guard code, a pattern, a network refusal and no expectation", () => {
  const dep = deployment();
  const def = { id: "x", title: "an attack for the test", who: "agent" as const };
  const guardErr = (code: number, contract = dep.channelGuard) => new SorobanError("HostError: Error(Auth, InvalidAction)", undefined, [{ contract, code }]);
  assert.equal(judge(guardErr(4117), { ...def, expect: 4117 }, dep.channelGuard).blocked, true);
  assert.equal(judge(guardErr(4117, contract(8)), { ...def, expect: 4117 }, dep.channelGuard).otherRefusal, true, "the same code from another contract");
  assert.equal(judge(guardErr(4104), def, dep.channelGuard).blocked, true, "no expectation: any contract refusal counts");
  const reentry = new SorobanError("HostError: Error(Context, InvalidAction)", undefined, [], ["contract re-entry is not allowed"]);
  assert.equal(judge(reentry, { ...def, expect: /re-entry/ }, dep.channelGuard).blocked, true);
  assert.equal(judge(reentry, { ...def, expect: /voucher check failed/ }, dep.channelGuard).otherRefusal, true);
  const badSeq = new SorobanError("send failed", "h", [], [], "txBadSeq");
  const r = judge(badSeq, def, dep.channelGuard);
  assert.equal(r.blocked, false);
  assert.equal(r.notRun, true);
  assert.equal(judge(new SorobanError("tx failed", "h", [], [], "txFailed"), def, dep.channelGuard).blocked, true, "a transaction that failed on chain was refused");
});

test("every attack that a guard rule or a contract check stops says which refusal it expects", () => {
  for (const x of ATTACKS) {
    if (x.id === "stop-paying") continue; // stopped by the provider's protocol, not a contract
    assert.ok(x.expect !== undefined, x.id);
  }
});

test("on a dry run the signed authorization expires two ledgers ahead, not 60", async () => {
  const { a, rpc } = actors(deployment(), "allowed");
  await CONTROLS[0]!.run(a);
  const creds = (signedEntry(rpc.simulated).credentials as unknown as { address: xdr.SorobanAddressCredentials }).address;
  assert.equal(DRY_RUN_VALID_LEDGERS, 2);
  assert.equal(creds.signatureExpirationLedger, 1_000 + DRY_RUN_VALID_LEDGERS);
});

test("pnpm attacks passes only when every attack is blocked and every control is allowed", () => {
  const blocked = { blocked: true };
  const noMerchant = { blocked: false, notApplicable: true as const };
  const allowed = { allowed: true };
  assert.equal(allAsExpected([blocked, blocked], [allowed]), true);
  assert.equal(allAsExpected([blocked, noMerchant], [{ allowed: false, notApplicable: true }]), true, "no merchant approved");
  assert.equal(allAsExpected([blocked, { blocked: false }], [allowed]), false, "one got through, or did not run");
  assert.equal(allAsExpected([blocked], [{ allowed: false }]), false, "the control was refused");
  assert.equal(allAsExpected([], []), false, "nothing ran");
});
