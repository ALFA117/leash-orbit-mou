/** The try box's one real send: only the approved merchant, only 0.01 USDC or less, only under the day cap, only when asked. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Address, Keypair, nativeToScVal, StrKey, type Transaction, xdr } from "@stellar/stellar-sdk";
import {
  type Attempt,
  FEE_MIN,
  feeAccountProblem,
  feePayer,
  parseTry,
  type PublicPepe,
  REAL_ANSWER_WITHIN_MS,
  REAL_DAY_CAP,
  REAL_MAX,
  REAL_SUBMIT_WITHIN_MS,
  REAL_TX_TIMEOUT_S,
  realRefusal,
  tryPay,
  tryReal,
  UnclearSend,
} from "../src/live/try.ts";
import { REAL_HEADER, REAL_SENDS_PER_MINUTE, tryHandler } from "../src/live/api.ts";
import { ROOT } from "../src/lib/config.ts";
import { CONFIRM_MARGIN_MS } from "../src/lib/soroban.ts";
import { TRY_MAX_DURATION_S, vercelConfig } from "../scripts/site-config.mjs";
import { fakeRpc, type Get, type Send } from "./fake-rpc.ts";

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const GUARD = contract(1);
const USDC = contract(2);
const PROVIDER = Keypair.random().publicKey();
const MERCHANT = Keypair.random().publicKey();

/** A public Pepe with one approved merchant, on an RPC address where nothing listens: every test passes a fake RPC. */
const pub: PublicPepe = {
  network: "testnet",
  rpcUrl: "https://127.0.0.1:1",
  networkPassphrase: "Test SDF Network ; September 2015",
  usdc: USDC,
  channelWasmHash: "00",
  factory: contract(3),
  ed25519Verifier: contract(4),
  channelGuard: GUARD,
  simulationSource: Keypair.random().publicKey(),
  pepeAccount: contract(5),
  agentRuleId: 1,
  agentPublicKey: "11".repeat(32),
  agentSecretHex: "22".repeat(32),
  commitmentPublicKey: "33".repeat(32),
  providers: [PROVIDER],
  dailyLimit: "5000000",
  maxRefundWait: 120,
  merchants: [MERCHANT],
  maxPayment: "1000000",
};

const fnName = (tx: Transaction) => {
  // stellar-sdk 17 decodes XDR unions into plain objects: the arm is a property.
  const op = tx.operations[0] as unknown as { func: { invokeContract: { functionName: { toString(): string } } } };
  return op.func.invokeContract.functionName.toString();
};

/** What the fee account looks like on the network: 10,000 XLM, the master key alone, thresholds 0. */
interface FeeAccount {
  balance: bigint;
  seqNum: bigint;
  numSubEntries: number;
  thresholds: number[];
}
const healthy: FeeAccount = { balance: 100_000_000_000n, seqNum: 100n, numSubEntries: 0, thresholds: [1, 0, 0, 0] };

/**
 * The scripted RPC of fake-rpc.ts, plus what a real send reads first: channel-guard's spent_today,
 * and the fee account. `refuse` makes the transfer's simulation fail like a contract refusal.
 */
function chain(spent: bigint | (() => bigint), opts: { funded?: boolean; refuse?: boolean; fee?: Partial<FeeAccount>; send?: Send[]; get?: Get[]; closeTime?: () => number } = {}) {
  const f = fakeRpc({ send: opts.send, get: opts.get, closeTime: opts.closeTime });
  const base = f.server as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const calls: string[] = [];
  const server = {
    getLatestLedger: base.getLatestLedger,
    sendTransaction: base.sendTransaction,
    getTransaction: base.getTransaction,
    async getLedgerEntries(...args: unknown[]) {
      calls.push("account");
      if (opts.funded === false) return { entries: [], latestLedger: 0 };
      const res = (await base.getLedgerEntries!(...args)) as { entries: { val: { type: string; value: { seqNum: bigint } } }[] };
      const fee = { ...healthy, ...opts.fee };
      const entry = res.entries[0]!;
      // The fake's own sequence number moves after each send; a test may pin another one.
      const value = { ...entry.val.value, ...fee, seqNum: opts.fee?.seqNum ?? entry.val.value.seqNum, thresholds: { value: Uint8Array.from(fee.thresholds) } };
      return { ...res, entries: [{ ...entry, val: { ...entry.val, value } }] };
    },
    async simulateTransaction(tx: Transaction) {
      const name = fnName(tx);
      calls.push(name);
      const ok = (await base.simulateTransaction!(tx)) as Record<string, unknown>;
      if (name === "spent_today") return { ...ok, result: { auth: [], retval: nativeToScVal(typeof spent === "function" ? spent() : spent, { type: "i128" }) } };
      if (name === "transfer" && opts.refuse) return { _parsed: true, id: "1", latestLedger: 0, events: [], error: "HostError: Error(Contract, #4105)" };
      return ok;
    },
  };
  return { server: server as never, sent: f.sent, calls };
}

/** Stands in for the simulation when the box does not send. Counts its calls. */
function simulated() {
  const seen: bigint[] = [];
  const attempt: Attempt = async (_a, _req, amount) => {
    seen.push(amount);
  };
  return { attempt, seen };
}

const merchantPay = (usdc: string) => parseTry({ action: "transfer", to: MERCHANT, usdc });

test("the caps: 0.01 USDC at most a payment, 0.25 USDC a day (half of public Pepe's 0.5 USDC budget)", () => {
  assert.equal(REAL_MAX, 100_000n);
  assert.equal(REAL_DAY_CAP, 2_500_000n);
  assert.equal(REAL_DAY_CAP * 2n, BigInt(pub.dailyLimit));
});

test("only a direct payment to the approved merchant, of 0.01 USDC or less, may be sent for real", () => {
  assert.equal(realRefusal(pub, merchantPay("0.01"), 100_000n), null);
  assert.equal(realRefusal(pub, merchantPay("0.0000001"), 1n), null);
  assert.match(String(realRefusal(pub, merchantPay("0.0100001"), 100_001n)), /0\.01 USDC or less/);
  assert.match(String(realRefusal(pub, merchantPay("0.00000001"), 0n)), /0\.01 USDC or less/);
  assert.match(String(realRefusal(pub, parseTry({ action: "transfer", to: PROVIDER, usdc: "0.01" }), 100_000n)), /approved merchant/);
  assert.match(String(realRefusal(pub, parseTry({ action: "open", to: MERCHANT, usdc: "0.01" }), 100_000n)), /direct payment/);
  assert.match(String(realRefusal(pub, parseTry({ action: "rewrite", to: MERCHANT, usdc: "0.01" }), 100_000n)), /direct payment/);
  assert.match(String(realRefusal({ ...pub, merchants: undefined }, merchantPay("0.01"), 100_000n)), /approved merchant/);
});

test("the fee payer is the agent key's own classic account: its secret is the published key, nothing new", () => {
  const live = JSON.parse(readFileSync(join(ROOT, "deployments", "public-pepe.json"), "utf8")) as PublicPepe;
  const kp = feePayer(live);
  assert.equal(Buffer.from(kp.rawPublicKey()).toString("hex"), live.agentPublicKey);
  assert.equal(kp.canSign(), true);
});

test("a simulated allowed merchant payment of 0.01 USDC offers a real send; other allowed cases do not", async () => {
  const { attempt } = simulated();
  assert.equal((await tryPay(pub, merchantPay("0.01"), attempt)).realOk, true);
  assert.equal((await tryPay(pub, merchantPay("0.05"), attempt)).realOk, undefined);
  assert.equal((await tryPay(pub, parseTry({ action: "open", to: PROVIDER, usdc: "0.01" }), attempt)).realOk, undefined);
});

test("a real send: checks the fee account and spent_today, then sends one USDC transfer signed by the fee payer", async () => {
  const c = chain(0n);
  const r = await tryReal(pub, merchantPay("0.01"), { server: c.server, pollMs: 1 });
  assert.equal(r.allowed, true);
  assert.equal(r.real?.sent, true);
  assert.equal(c.sent.length, 1);
  const tx = c.sent[0]!;
  assert.equal(tx.source, feePayer(pub).publicKey());
  assert.equal(fnName(tx), "transfer");
  assert.equal(r.real?.hash, Buffer.from(tx.hash()).toString("hex"));
  assert.equal(r.real?.link, `https://stellar.expert/explorer/testnet/tx/${r.real?.hash}`);
  assert.match(r.detail, /really happened/);
  assert.match(r.detail, /public on purpose/);
  assert.equal(r.realOk, undefined);
  // The reads came before the send, and the cap was read again when its turn came, just before the build.
  assert.deepEqual(c.calls, ["account", "account", "spent_today", "account", "spent_today", "account", "transfer", "account", "transfer"]);
  // The transaction is valid for a short time, so it lands or expires while the visitor waits.
  const validFor = Number(tx.timeBounds?.maxTime) * 1000 - Date.now();
  assert.ok(validFor > 0 && validFor <= REAL_TX_TIMEOUT_S * 1000, `valid for ${validFor} ms`);
});

test("spent_today + amount may reach 0.25 USDC exactly, never pass it", async () => {
  const atCap = chain(REAL_DAY_CAP - REAL_MAX);
  assert.equal((await tryReal(pub, merchantPay("0.01"), { server: atCap.server, pollMs: 1 })).real?.sent, true);
  assert.equal(atCap.sent.length, 1);

  const over = chain(REAL_DAY_CAP - REAL_MAX + 1n);
  const sim = simulated();
  const r = await tryReal(pub, merchantPay("0.01"), { server: over.server, simulate: sim.attempt });
  assert.equal(over.sent.length, 0, "nothing is sent over the cap");
  assert.deepEqual(sim.seen, [100_000n], "it simulates instead");
  assert.equal(r.allowed, true);
  assert.equal(r.real?.sent, false);
  assert.match(String(r.real?.note), /Real sends paused until 00:00 UTC to keep the box working/);
  assert.match(String(r.real?.note), /Simulated instead\.$/);
  assert.equal(r.realOk, undefined, "no second offer while paused");
});

/** A chain whose spent_today grows by 0.01 USDC with each transfer that lands, starting at `spent`. */
function spending(spent: bigint) {
  const c = chain(() => spent);
  const server = c.server as unknown as { getTransaction(h: string): Promise<{ status: string }> };
  const get = server.getTransaction;
  const inner = async (h: string) => {
    const r = await get(h);
    if (r.status === "SUCCESS") spent += REAL_MAX;
    return r;
  };
  server.getTransaction = inner;
  return { ...c, spent: () => spent };
}

test("20 real sends at once never pass the day's cap: each reads spent_today again when its turn comes", async () => {
  for (const [start, fit] of [[2_400_000n, 1], [2_350_000n, 1], [2_200_000n, 3], [2_500_000n, 0]] as const) {
    const c = spending(start);
    const sim = simulated();
    const all = await Promise.all(Array.from({ length: 20 }, () => tryReal(pub, merchantPay("0.01"), { server: c.server, pollMs: 1, simulate: sim.attempt })));
    assert.equal(c.sent.length, fit, `from ${start}`);
    assert.equal(all.filter((r) => r.real?.sent).length, fit);
    assert.ok(c.spent() <= REAL_DAY_CAP, `spent ${c.spent()}`);
    for (const r of all.filter((x) => !x.real?.sent)) assert.match(String(r.real?.note), /^Real sends paused until 00:00 UTC .* Simulated instead\.$/);
    assert.equal(sim.seen.length, 20 - fit, "the others are simulated");
  }
});

test("a real send always fits inside the function's time: hand over, expire, answer, then maxDuration", () => {
  assert.equal(vercelConfig.functions["api/try.js"].maxDuration, TRY_MAX_DURATION_S);
  assert.ok(REAL_SUBMIT_WITHIN_MS + REAL_TX_TIMEOUT_S * 1000 + CONFIRM_MARGIN_MS < REAL_ANSWER_WITHIN_MS, "a send handed over at the last moment still gets its own answer");
  assert.ok(REAL_ANSWER_WITHIN_MS + 5_000 <= TRY_MAX_DURATION_S * 1000, "the answer leaves before Vercel ends the function");
});

test("a send that waited too long for its turn is not sent, and says so", async () => {
  const c = chain(0n);
  const sim = simulated();
  const r = await tryReal(pub, merchantPay("0.01"), { server: c.server, pollMs: 1, simulate: sim.attempt, submitWithinMs: -1 });
  assert.equal(c.sent.length, 0);
  assert.equal(r.real?.sent, false);
  assert.match(String(r.real?.note), /^Not sent: testnet is slow right now.* Simulated instead\.$/);
});

test("the RPC hangs after the hand over: the answer still comes in time, with the hash and link", async () => {
  const c = chain(0n);
  const server = { ...(c.server as object), getTransaction: () => new Promise(() => {}) };
  // The fee account's queue is per process: this hung send must not hold up the other tests, so it has its own key.
  const own = { ...pub, agentSecretHex: "44".repeat(32) };
  const handler = tryHandler(own, simulated().attempt, { server: server as never, pollMs: 1, answerWithinMs: 50 });
  const r = await call(handler, "POST", { action: "transfer", to: MERCHANT, usdc: "0.01", send: "real" });
  assert.equal(r.status, 502);
  const hash = Buffer.from(c.sent[0]!.hash()).toString("hex");
  assert.equal(r.body.hash, hash);
  assert.equal(r.body.link, `https://stellar.expert/explorer/testnet/tx/${hash}`);
  assert.equal(r.body.notSent, undefined);
});

test("the RPC hangs before the hand over: the answer says nothing was sent, and nothing is sent later either", async () => {
  const c = chain(0n);
  let wake!: () => void;
  const hang = new Promise<void>((r) => (wake = r));
  const inner = c.server as unknown as { getLatestLedger(): Promise<unknown> };
  const server = { ...(c.server as object), getLatestLedger: async () => { await hang; return inner.getLatestLedger(); } };
  const own = { ...pub, agentSecretHex: "55".repeat(32) };
  const handler = tryHandler(own, simulated().attempt, { server: server as never, pollMs: 1, answerWithinMs: 50 });
  const r = await call(handler, "POST", { action: "transfer", to: MERCHANT, usdc: "0.01", send: "real" });
  assert.equal(r.status, 502);
  assert.equal(r.body.notSent, true);
  assert.equal(r.body.hash, undefined);
  // The RPC answers after the visitor was told: like a paused server instance that wakes up again.
  wake();
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(c.sent.length, 0);
});

test("a request outside the caps is simulated even with the real flag, and never reaches the network", async () => {
  for (const req of [merchantPay("0.02"), parseTry({ action: "transfer", to: PROVIDER, usdc: "0.01" }), parseTry({ action: "open", to: PROVIDER, usdc: "0.01" })]) {
    const c = chain(0n);
    const sim = simulated();
    const r = await tryReal(pub, req, { server: c.server, simulate: sim.attempt });
    assert.equal(c.sent.length, 0);
    assert.deepEqual(c.calls, [], "not even spent_today is read");
    assert.equal(sim.seen.length, 1);
    assert.equal(r.real?.sent, false);
    assert.match(String(r.real?.note), /Simulated instead/);
  }
});

test("no fee account on the network: real sends are off and the box says so", async () => {
  const c = chain(0n, { funded: false });
  const sim = simulated();
  const r = await tryReal(pub, merchantPay("0.01"), { server: c.server, simulate: sim.attempt });
  assert.equal(c.sent.length, 0);
  assert.equal(r.real?.sent, false);
  assert.match(String(r.real?.note), new RegExp(`^Real sends are off: the fee account ${feePayer(pub).publicKey()} has no testnet XLM\\. Simulated instead\\.$`));
});

test("a fee account someone emptied or changed: real sends are off and the box says so, before sending anything", async () => {
  const reserve = 2n * 5_000_000n;
  const cases: [Partial<FeeAccount>, RegExp][] = [
    [{ balance: reserve + FEE_MIN - 1n }, /has less than 5 testnet XLM it can spend/],
    [{ balance: reserve + 3n * 5_000_000n + FEE_MIN - 1n, numSubEntries: 3 }, /has less than 5 testnet XLM it can spend/],
    [{ thresholds: [0, 0, 0, 0] }, /no longer accepts the public key's signature/],
    [{ thresholds: [1, 0, 2, 2] }, /no longer accepts the public key's signature/],
    [{ seqNum: 2n ** 63n - 2n }, /has run out of sequence numbers/],
  ];
  for (const [fee, why] of cases) {
    const c = chain(0n, { fee });
    const sim = simulated();
    const r = await tryReal(pub, merchantPay("0.01"), { server: c.server, simulate: sim.attempt });
    assert.equal(c.sent.length, 0, `nothing sent for ${JSON.stringify(fee, (_k, v) => (typeof v === "bigint" ? String(v) : v))}`);
    assert.deepEqual(c.calls, ["account"], "spent_today is not even read");
    assert.equal(sim.seen.length, 1, "it simulates instead");
    assert.equal(r.real?.sent, false);
    assert.match(String(r.real?.note), /^Real sends are off: /);
    assert.match(String(r.real?.note), why);
  }
  // Exactly enough is enough.
  assert.equal(feeAccountProblem("G", { val: { type: "account", value: { balance: reserve + FEE_MIN, seqNum: 1n, numSubEntries: 0, thresholds: { value: Uint8Array.from([1, 0, 1, 1]) } } } }), null);
});

test("refused in the send's own simulation: nothing is sent, and the verdict is shown", async () => {
  const c = chain(0n, { refuse: true });
  const r = await tryReal(pub, merchantPay("0.01"), { server: c.server, pollMs: 1, simulate: simulated().attempt });
  assert.equal(c.sent.length, 0);
  assert.equal(r.allowed, false);
  assert.equal(r.real?.sent, false);
  assert.match(String(r.real?.note), /nothing was sent/);
});

/** A fake Vercel request and response. */
async function call(handler: ReturnType<typeof tryHandler>, method: string, query: Record<string, string>, headers: Record<string, string> = { [REAL_HEADER]: "real" }, ip = "203.0.113.8") {
  let status = 0;
  let body = "";
  const res = {
    statusCode: 0,
    setHeader() {},
    end(b: string) {
      status = this.statusCode;
      body = b;
    },
  };
  await handler({ method, query, headers: { "x-forwarded-for": ip, ...headers }, url: "/api/try" } as never, res as never);
  return { status, body: JSON.parse(body) as Record<string, unknown> };
}

test("the API sends for real only on POST with send=real: a GET with the flag still only simulates", async () => {
  const q = { action: "transfer", to: MERCHANT, usdc: "0.01" };
  const c = chain(0n);
  const handler = tryHandler(pub, simulated().attempt, { server: c.server, pollMs: 1 });

  const get = await call(handler, "GET", { ...q, send: "real" });
  assert.equal(get.status, 200);
  assert.equal(get.body.real, undefined);
  assert.equal(get.body.realOk, true);
  assert.equal(c.sent.length, 0);

  assert.equal((await call(handler, "POST", q)).status, 405, "POST without the flag");
  assert.equal((await call(handler, "POST", { ...q, send: "yes" })).status, 405);
  assert.equal(c.sent.length, 0);

  const post = await call(handler, "POST", { ...q, send: "real" });
  assert.equal(post.status, 200);
  assert.equal((post.body.real as { sent: boolean }).sent, true);
  assert.equal(c.sent.length, 1);
});

const result = (r: xdr.TransactionResultResult) => new xdr.TransactionResult({ feeCharged: 100n, result: r, ext: xdr.TransactionResultExt.v0() });
const trapped = () => result(xdr.TransactionResultResult.txFailed([xdr.OperationResult.opInner(xdr.OperationResultTr.invokeHostFunction(xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped()))]));

/** A diagnostic event for a contract error, as the RPC reports one for a transaction that failed in its ledger. */
function errorEvent(contractId: string, code: number): xdr.DiagnosticEvent {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: (Address.fromString(contractId).toScAddress() as unknown as { contractId: xdr.ContractId }).contractId,
      type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics: [xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(xdr.ScError.sceContract(code))], data: xdr.ScVal.scvVoid() })),
    }),
  });
}

test("testnet refuses the transaction itself at the door: a clear answer that nothing was sent, not an unclear 502", async () => {
  const c = chain(0n, { send: [{ status: "ERROR", errorResult: result(xdr.TransactionResultResult.txInsufficientBalance()) }] });
  const handler = tryHandler(pub, simulated().attempt, { server: c.server, pollMs: 1 });
  const r = await call(handler, "POST", { action: "transfer", to: MERCHANT, usdc: "0.01", send: "real" });
  assert.equal(r.status, 200);
  assert.equal(c.sent.length, 1, "it was handed over once, and refused");
  const real = r.body.real as { sent: boolean; hash?: string; note: string };
  assert.equal(real.sent, false);
  assert.equal(real.hash, undefined);
  assert.match(real.note, /Testnet refused the transaction itself \(txInsufficientBalance\), so nothing was sent and no USDC moved\./);
  assert.equal(r.body.allowed, true, "the leash allowed it; the network refused the transaction");
});

test("a refusal after a send that got no answer is not called certain: that copy may be out there, so its hash is given", async () => {
  const c = chain(0n, { send: [new Error("ECONNRESET"), { status: "ERROR", errorResult: result(xdr.TransactionResultResult.txBadSeq()) }], get: ["NOT_FOUND"] });
  const e = await tryReal(pub, merchantPay("0.01"), { server: c.server, pollMs: 1, simulate: simulated().attempt }).catch((x: unknown) => x);
  assert.ok(e instanceof UnclearSend, String(e));
  assert.equal(e.hash, Buffer.from(c.sent[0]!.hash()).toString("hex"));
  assert.equal(e.link, `https://stellar.expert/explorer/testnet/tx/${e.hash}`);
});

test("a real send that failed in its ledger on a contract error: its hash, and no claim that it was refused before sending", async () => {
  const c = chain(0n, { get: [{ status: "FAILED", resultXdr: trapped(), diagnosticEventsXdr: [errorEvent(GUARD, 4105)] } as never] });
  const r = await tryReal(pub, merchantPay("0.01"), { server: c.server, pollMs: 1, simulate: simulated().attempt });
  assert.equal(c.sent.length, 1);
  const hash = Buffer.from(c.sent[0]!.hash()).toString("hex");
  assert.equal(r.allowed, false);
  assert.equal(r.real?.sent, false);
  assert.equal(r.real?.hash, hash);
  assert.equal(r.real?.link, `https://stellar.expert/explorer/testnet/tx/${hash}`);
  assert.equal(r.real?.note, "Sent, but it failed in its ledger, so no USDC moved.");
  assert.match(r.detail, /failed in its ledger, so no USDC moved\.$/);
  assert.doesNotMatch(r.detail, /\.\./);
});

test("a real send that failed in its ledger for another reason: its hash and the code, never an unclear 502", async () => {
  const c = chain(0n, { get: [{ status: "FAILED", resultXdr: trapped() }] });
  const handler = tryHandler(pub, simulated().attempt, { server: c.server, pollMs: 1 });
  const r = await call(handler, "POST", { action: "transfer", to: MERCHANT, usdc: "0.01", send: "real" });
  assert.equal(r.status, 200);
  const hash = Buffer.from(c.sent[0]!.hash()).toString("hex");
  const real = r.body.real as { sent: boolean; hash?: string; link?: string; note: string };
  assert.equal(real.sent, false);
  assert.equal(real.hash, hash);
  assert.equal(real.link, `https://stellar.expert/explorer/testnet/tx/${hash}`);
  assert.match(real.note, /failed in its ledger \(txFailed \(invokeHostFunctionTrapped\)\), so no USDC moved/);
});

test("a real send no ledger took before its time bound: a clear answer that no USDC moved, and it may be tried again", async () => {
  const now = Date.now;
  // The RPC is up to date: its latest ledger closed after the time bound.
  const c = chain(0n, { get: ["NOT_FOUND"], closeTime: () => Math.floor(Date.now() / 1000) });
  const server = { ...(c.server as object), sendTransaction: async (tx: Transaction) => { const sent = await (c.server as unknown as { sendTransaction(t: Transaction): Promise<unknown> }).sendTransaction(tx); Date.now = () => now() + 200_000; return sent; } };
  try {
    const handler = tryHandler(pub, simulated().attempt, { server: server as never, pollMs: 1 });
    const r = await call(handler, "POST", { action: "transfer", to: MERCHANT, usdc: "0.01", send: "real" });
    assert.equal(r.status, 200);
    assert.equal(r.body.realOk, true);
    const hash = Buffer.from(c.sent[0]!.hash()).toString("hex");
    const real = r.body.real as { sent: boolean; expired?: boolean; hash?: string; link?: string; note: string };
    assert.deepEqual({ ...real, note: "" }, { sent: false, expired: true, hash, link: `https://stellar.expert/explorer/testnet/tx/${hash}`, note: "" });
    assert.match(real.note, /no USDC moved/);
  } finally {
    Date.now = now;
  }
});

test("a real send whose result never came, from an RPC that is behind: a 502 that carries its hash and link", async () => {
  const now = Date.now;
  // "Not found" from an RPC that has not reached the time bound proves nothing: the ledger it misses may hold it.
  const c = chain(0n, { get: ["NOT_FOUND"], closeTime: () => Math.floor(now() / 1000) });
  // Past the transaction's time bound as soon as it is sent, so the test does not wait two minutes.
  const server = { ...(c.server as object), sendTransaction: async (tx: Transaction) => { const sent = await (c.server as unknown as { sendTransaction(t: Transaction): Promise<unknown> }).sendTransaction(tx); Date.now = () => now() + 200_000; return sent; } };
  try {
    const handler = tryHandler(pub, simulated().attempt, { server: server as never, pollMs: 1 });
    const r = await call(handler, "POST", { action: "transfer", to: MERCHANT, usdc: "0.01", send: "real" });
    assert.equal(r.status, 502);
    const hash = Buffer.from(c.sent[0]!.hash()).toString("hex");
    assert.equal(r.body.real, true);
    assert.equal(r.body.hash, hash);
    assert.equal(r.body.link, `https://stellar.expert/explorer/testnet/tx/${hash}`);
  } finally {
    Date.now = now;
  }
});

test("testnet stops answering before the transaction is handed over: a 502 that says nothing was sent", async () => {
  const c = chain(0n);
  const server = { ...(c.server as object), getLatestLedger: async () => Promise.reject(new Error("socket hang up")) };
  const handler = tryHandler(pub, simulated().attempt, { server: server as never, pollMs: 1 });
  const r = await call(handler, "POST", { action: "transfer", to: MERCHANT, usdc: "0.01", send: "real" });
  assert.equal(r.status, 502);
  assert.equal(r.body.real, true);
  assert.equal(r.body.notSent, true);
  assert.match(String(r.body.error), /socket hang up\), so nothing was sent$/);
  assert.equal(r.body.hash, undefined);
  assert.equal(c.sent.length, 0);
});


test("a real send needs the header, and a browser request marked cross-site is refused", async () => {
  const q = { action: "transfer", to: MERCHANT, usdc: "0.01", send: "real" };
  const c = chain(0n);
  const handler = tryHandler(pub, simulated().attempt, { server: c.server, pollMs: 1 });
  // What another website can send without a preflight: a POST with no custom header.
  const plain = await call(handler, "POST", q, {});
  assert.equal(plain.status, 403);
  assert.match(String(plain.body.error), /x-leash-send: real/);
  assert.equal((await call(handler, "POST", q, { [REAL_HEADER]: "yes" })).status, 403);
  assert.equal((await call(handler, "POST", q, { [REAL_HEADER]: "real", "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal(c.sent.length, 0);
  assert.deepEqual(c.calls, [], "a refused request never reaches testnet");
  const same = await call(handler, "POST", q, { [REAL_HEADER]: "real", "sec-fetch-site": "same-origin" });
  assert.equal(same.status, 200);
  assert.equal(c.sent.length, 1);
});

test("real sends have their own limit: a few a minute per visitor, so one visitor cannot use up the day's real sends", async () => {
  assert.equal(REAL_SENDS_PER_MINUTE, 2);
  const q = { action: "transfer", to: MERCHANT, usdc: "0.01", send: "real" };
  const c = chain(0n);
  const handler = tryHandler(pub, simulated().attempt, { server: c.server, pollMs: 1 });
  for (let i = 0; i < REAL_SENDS_PER_MINUTE; i++) assert.equal((await call(handler, "POST", q)).status, 200);
  const limited = await call(handler, "POST", q);
  assert.equal(limited.status, 429);
  assert.match(String(limited.body.error), /real sends a minute/);
  assert.equal(c.sent.length, REAL_SENDS_PER_MINUTE);
  // Simulations from the same visitor still run, and another visitor can still send.
  assert.equal((await call(handler, "GET", { action: "transfer", to: MERCHANT, usdc: "0.01" })).status, 200);
  assert.equal((await call(handler, "POST", q, undefined, "198.51.100.9")).status, 200);
});
