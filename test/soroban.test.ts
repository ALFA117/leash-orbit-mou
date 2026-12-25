/** The Soroban client against a scripted RPC: busy networks, lost answers, and one transaction per fee account at a time. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Keypair, Networks, StrKey, type Transaction, type rpc, xdr } from "@stellar/stellar-sdk";
import type { Deployment } from "../src/lib/config.ts";
import { explain } from "../src/lib/explain.ts";
import { Soroban, SorobanError, txResultCode } from "../src/lib/soroban.ts";
import { fakeRpc } from "./fake-rpc.ts";

const dep = { networkPassphrase: Networks.TESTNET, rpcUrl: "https://rpc.invalid" } as Deployment;
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));

/** The fake RPC with a Soroban client that sends through it, polling every 5 ms. */
function fake(script: Parameters<typeof fakeRpc>[0]) {
  const f = fakeRpc(script);
  return { ...f, sb: new Soroban(dep, Keypair.random(), false, { server: f.server, pollMs: 5 }) };
}

const hashOf = (tx: Transaction) => Buffer.from(tx.hash()).toString("hex");
const result = (r: xdr.TransactionResultResult) => new xdr.TransactionResult({ feeCharged: 100n, result: r, ext: xdr.TransactionResultExt.v0() });

test("TRY_AGAIN_LATER, then PENDING, then SUCCESS: the same signed transaction is sent again and its hash returned", async () => {
  const { sb, log, sent } = fake({ send: ["TRY_AGAIN_LATER", "PENDING"], get: ["NOT_FOUND", "SUCCESS"] });
  const r = await sb.invoke(CONTRACT, "ping", []);
  assert.equal(sent.length, 2);
  assert.equal(hashOf(sent[1]!), hashOf(sent[0]!)); // resent as is, not rebuilt
  assert.equal(r.hash, hashOf(sent[0]!));
  assert.equal(r.returnValue, 42);
  assert.deepEqual(log.slice(-4), ["send 101 TRY_AGAIN_LATER", "send 101 PENDING", "get NOT_FOUND", "get SUCCESS"]);
});

test("getTransaction failing once (no answer) is asked again, and the hash is returned", async () => {
  const { sb, sent } = fake({ get: [new Error("socket hang up"), "SUCCESS"] });
  const r = await sb.invoke(CONTRACT, "ping", []);
  assert.equal(r.hash, hashOf(sent[0]!));
  assert.equal(sent.length, 1);
});

test("two invoke() calls at once from one fee account are sent one after the other", async () => {
  const { sb, log, sent } = fake({ get: ["NOT_FOUND", "NOT_FOUND", "SUCCESS", "NOT_FOUND", "SUCCESS"] });
  const [a, b] = await Promise.all([sb.invoke(CONTRACT, "first", []), sb.invoke(CONTRACT, "second", [])]);
  // The second is built only after the first is in a ledger, so it gets the next sequence number.
  assert.deepEqual(sent.map((t) => t.sequence), ["101", "102"]);
  assert.notEqual(a.hash, b.hash);
  const firstDone = log.indexOf("get SUCCESS");
  assert.ok(log.indexOf("account 101") > firstDone, log.join(" | "));
  assert.ok(log.indexOf("send 102 PENDING") > firstDone, log.join(" | "));
});

test("a refused send names the network's result code, and does not block the next transaction", async () => {
  const { sb } = fake({ send: [{ status: "ERROR", errorResult: result(xdr.TransactionResultResult.txBadSeq()) }, "PENDING"] });
  const e = await sb.invoke(CONTRACT, "ping", []).catch((x: unknown) => x);
  assert.ok(e instanceof SorobanError);
  assert.equal(e.resultCode, "txBadSeq");
  assert.equal(e.message, "send failed: txBadSeq");
  assert.equal(explain(e, "CGUARD").by, "Stellar network: txBadSeq");
  assert.match((await sb.invoke(CONTRACT, "ping", [])).hash, /^[0-9a-f]{64}$/);
});

test("a send with no answer that reached the network anyway is not reported as failed", async () => {
  // The first send got through but its answer was lost; the resend is then a txBadSeq.
  const { sb, sent } = fake({ send: [new Error("ECONNRESET"), { status: "ERROR", errorResult: result(xdr.TransactionResultResult.txBadSeq()) }], get: ["SUCCESS"] });
  const r = await sb.invoke(CONTRACT, "ping", []);
  assert.equal(sent.length, 2);
  assert.equal(r.hash, hashOf(sent[0]!));
});

test("a transaction that failed in a ledger names the operation's code", async () => {
  const trapped = xdr.TransactionResultResult.txFailed([
    xdr.OperationResult.opInner(xdr.OperationResultTr.invokeHostFunction(xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped())),
  ]);
  assert.equal(txResultCode(result(trapped)), "txFailed (invokeHostFunctionTrapped)");
  const { sb } = fake({ get: [{ status: "FAILED", resultXdr: result(trapped) }] });
  const e = await sb.invoke(CONTRACT, "ping", []).catch((x: unknown) => x);
  assert.ok(e instanceof SorobanError);
  assert.equal(e.resultCode, "txFailed (invokeHostFunctionTrapped)");
  assert.match(e.message, /^tx [0-9a-f]{64} failed: txFailed \(invokeHostFunctionTrapped\)$/);
  assert.match(e.txHash ?? "", /^[0-9a-f]{64}$/);
});

test("an RPC that does not answer is not reported as a missing account", async () => {
  const server = { getLedgerEntries: async () => Promise.reject(new Error("fetch failed")) } as unknown as rpc.Server;
  const sb = new Soroban(dep, Keypair.random(), true, { server });
  await assert.rejects(sb.read(CONTRACT, "balance"), /^Error: fetch failed$/);
  const empty = { getLedgerEntries: async () => ({ entries: [], latestLedger: 1 }) } as unknown as rpc.Server;
  await assert.rejects(new Soroban(dep, Keypair.random(), true, { server: empty }).read(CONTRACT, "balance"), /Account not found/);
});

test("a transaction is valid for 120 s unless the caller asks for less, and onTurn or onSubmit can stop it before it is sent", async () => {
  const f = fakeRpc();
  const key = Keypair.random();
  const validFor = (tx: Transaction) => Math.round(Number(tx.timeBounds?.maxTime) - Date.now() / 1000);
  await new Soroban(dep, key, false, { server: f.server, pollMs: 5 }).invoke(CONTRACT, "ping", []);
  assert.ok(Math.abs(validFor(f.sent[0]!) - 120) <= 2, `${validFor(f.sent[0]!)} s`);

  const handed: string[] = [];
  await new Soroban(dep, key, false, { server: f.server, pollMs: 5, txTimeoutS: 20, onSubmit: (h) => void handed.push(h) }).invoke(CONTRACT, "ping", []);
  assert.ok(Math.abs(validFor(f.sent[1]!) - 20) <= 2, `${validFor(f.sent[1]!)} s`);
  assert.deepEqual(handed, [hashOf(f.sent[1]!)]);

  const stop = () => {
    throw new Error("not now");
  };
  await assert.rejects(new Soroban(dep, key, false, { server: f.server, onTurn: stop }).invoke(CONTRACT, "ping", []), /not now/);
  await assert.rejects(new Soroban(dep, key, false, { server: f.server, onSubmit: stop }).invoke(CONTRACT, "ping", []), /not now/);
  assert.equal(f.sent.length, 2, "nothing more was sent");
});

test("rpcTimeoutMs: an RPC that accepts the request and never answers does not hold the caller", { timeout: 5000 }, async () => {
  const silent = createServer(() => {});
  await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`;
    const sb = new Soroban({ ...dep, rpcUrl: url }, Keypair.random(), false, { rpcTimeoutMs: 100 });
    await assert.rejects(sb.invoke(CONTRACT, "ping", []), /timeout/i);
  } finally {
    silent.closeAllConnections();
    silent.close();
  }
});

const sb = (server: rpc.Server) => new Soroban(dep, Keypair.random(), false, { server, pollMs: 5 });

test("a read that the RPC refuses because it is full or down is asked again; a contract's refusal is not", async () => {
  const busy = { error: "preflight queue full; retry later", events: [], latestLedger: 1, id: "1", _parsed: true };
  const down = Object.assign(new Error("Request failed with status code 503"), { response: { status: 503 } });
  // Seen on the public testnet RPC on 2026-12-25, in the middle of a reclaim's wait. A JSON-RPC error is thrown as it came.
  const bytes = { code: -32603, message: "the node holds its most response bytes already; retry later" };
  for (const name of ["simulateTransaction", "getLedgerEntries", "getLatestLedger"] as const) {
    for (const says of [() => (name === "simulateTransaction" ? busy : Promise.reject(down)), () => Promise.reject(down), () => Promise.reject(bytes)]) {
      const f = fakeRpc({});
      const server = f.server as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
      const real = server[name]!.bind(server);
      let refused = 0;
      server[name] = async (...a) => {
        if (refused >= 2) return real(...a);
        refused++;
        return says();
      };
      assert.equal((await sb(f.server).invoke(CONTRACT, "refund", [])).hash.length, 64, name);
      assert.equal(refused, 2);
      assert.equal(f.sent.length, 1, "sent once");

      // It gives up in the end, with the RPC's own words.
      server[name] = async () => says();
      await assert.rejects(sb(f.server).invoke(CONTRACT, "refund", []), (e: { message: string }) => /preflight queue full|status code 503|most response bytes/.test(e.message));
      assert.equal(f.sent.length, 1);
    }
  }
  const f = fakeRpc({});
  let asked = 0;
  f.server.simulateTransaction = (async () => {
    asked++;
    return { ...busy, error: "HostError: Error(Contract, #4105)" };
  }) as unknown as typeof f.server.simulateTransaction;
  await assert.rejects(sb(f.server).read(CONTRACT, "balance"), /4105/);
  assert.equal(asked, 1);
});
