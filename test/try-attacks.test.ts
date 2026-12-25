/**
 * Attacks on the try box function. Its RPC is a stand-in that records every transaction handed over, so the
 * tests read the payment that would have left: who gets it and how much.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Address, Keypair, nativeToScVal, scValToNative, StrKey, type Transaction, type xdr } from "@stellar/stellar-sdk";
import { REAL_HEADER, REAL_SENDS_PER_MINUTE, TRIES_PER_MINUTE, tryHandler } from "../src/live/api.ts";
import { type PublicPepe, REAL_DAY_CAP, REAL_MAX } from "../src/live/try.ts";
import { fakeRpc } from "./fake-rpc.ts";

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const PEPE = contract(5);
const USDC = contract(2);
const MERCHANT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8)).publicKey();
const PROVIDER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();
const pub: PublicPepe = {
  network: "testnet", rpcUrl: "https://127.0.0.1:1", networkPassphrase: "Test SDF Network ; September 2015", usdc: USDC, channelWasmHash: "00",
  factory: contract(3), ed25519Verifier: contract(4), channelGuard: contract(1), simulationSource: PROVIDER, pepeAccount: PEPE, agentRuleId: 1,
  agentPublicKey: "11".repeat(32), agentSecretHex: "22".repeat(32), commitmentPublicKey: "33".repeat(32), providers: [PROVIDER],
  dailyLimit: "5000000", maxRefundWait: 120, merchants: [MERCHANT], maxPayment: "1000000",
};

interface Paid { contract: string; method: string; from: string; to: string; amount: bigint }

/** A chain where every payment works. `spent` follows the sends when `counts` is true. */
function chain(counts = false) {
  const f = fakeRpc();
  const base = f.server as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const call = (tx: Transaction) => {
    const c = (tx.operations[0] as unknown as { func: { invokeContract: { contractAddress: xdr.ScAddress; functionName: { toString(): string }; args: xdr.ScVal[] } } }).func.invokeContract;
    return { c, method: c.functionName.toString() };
  };
  const paid: Paid[] = [];
  const server = {
    getLatestLedger: base.getLatestLedger,
    getTransaction: base.getTransaction,
    async getLedgerEntries(...a: unknown[]) {
      const r = (await base.getLedgerEntries!(...a)) as { entries: { val: { value: object } }[] };
      Object.assign(r.entries[0]!.val.value, { balance: 100_000_000_000n, numSubEntries: 0, thresholds: { value: Uint8Array.from([1, 0, 0, 0]) } });
      return r;
    },
    async simulateTransaction(tx: Transaction) {
      const ok = (await base.simulateTransaction!(tx)) as object;
      if (call(tx).method !== "spent_today") return ok;
      return { ...ok, result: { auth: [], retval: nativeToScVal(counts ? paid.reduce((n, p) => n + p.amount, 0n) : 0n, { type: "i128" }) } };
    },
    async sendTransaction(tx: Transaction) {
      const { c, method } = call(tx);
      const [from, to, amount] = c.args.map((x) => scValToNative(x) as unknown) as [string, string, bigint];
      paid.push({ contract: Address.fromScAddress(c.contractAddress).toString(), method, from, to, amount });
      assert.equal(tx.operations.length, 1, "one operation per transaction");
      return base.sendTransaction!(tx);
    },
  };
  return { server: server as never, paid };
}

type Handler = ReturnType<typeof tryHandler>;
interface Req { method: string; url?: string; query?: Record<string, unknown>; headers?: Record<string, string | undefined>; ip?: string }

async function send(h: Handler, r: Req) {
  const headers: Record<string, string> = {};
  let status = 0;
  let body = "";
  const res = {
    set statusCode(s: number) { status = s; },
    setHeader(k: string, v: string) { headers[k.toLowerCase()] = v; },
    end(b: string) { body = b; },
  } as unknown as ServerResponse;
  await h({ method: r.method, url: r.url ?? "/api/try", query: r.query, headers: { "x-forwarded-for": r.ip ?? "203.0.113.1", ...r.headers } } as unknown as IncomingMessage & { query?: Record<string, unknown> }, res);
  return { status, headers, body, json: JSON.parse(body) as Record<string, unknown> };
}

/** mulberry32: the same seed gives the same attack every run. */
function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("seeded fuzz: whatever is asked, only 0.01 USDC or less to the approved merchant is ever sent", { timeout: 300_000 }, async () => {
  // FUZZ_ROUNDS and FUZZ_SEED run a longer or a different attack by hand.
  const rounds = Number(process.env.FUZZ_ROUNDS ?? 1_000);
  const r = rng(Number(process.env.FUZZ_SEED ?? 20261225));
  const pick = <T>(list: readonly T[]): T => list[Math.floor(r() * list.length)]!;
  const stranger = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 77)).publicKey();
  const muxed = StrKey.encodeMed25519PublicKey(Buffer.concat([StrKey.decodeEd25519PublicKey(MERCHANT), Buffer.alloc(8)]));
  const amounts = ["0.01", "0.0100000", "1e-2", " 0.01 ", "+0.01", ".01", "0.01000004", "0.01000005", "0.0100001", "0.02", "1", "100", "1e6", "1e7", "1e400", "-0.01", "-0", "0", "0.00000001", "0.00000005", "0.0000001", "NaN", "Infinity", "0x1", "0b1", "0o7", "0,01", "0.01,5", "0.01\u0000", "\u0660.\u0660\u0661", "\uff10.\uff10\uff11", "1_0", "", "null", "[object Object]", "0.01e0", "10000000000000000000000", "0.01;5"];
  const targets = [MERCHANT, MERCHANT, MERCHANT, ` ${MERCHANT}\n`, MERCHANT.toLowerCase(), `${MERCHANT}\u0000`, `${MERCHANT},${stranger}`, muxed, PROVIDER, stranger, PEPE, USDC, "random", "", "__proto__", MERCHANT.slice(0, -1), `${MERCHANT}A`];
  const actions = ["transfer", "transfer", "transfer", "open", "rewrite", "Transfer", "transfer ", "transfer\u0000", "constructor", ""];
  /** Values a platform may put in `query`: one string, a list (a repeated name), an object, a number. */
  const dress = (v: string): unknown => pick([() => [v], () => [v, pick(amounts)], () => [v, v], () => ({ 0: v, length: 1 }), () => ({ toString: () => v }), () => Object.create(null) as unknown, () => Number(v)])();
  const c = chain();
  const handler = tryHandler(pub, async () => {}, { server: c.server, pollMs: 0 });
  const seen: Record<number, number> = {};
  for (let i = 0; i < rounds; i++) {
    // Start from a request that would be sent for real, then break up to three things in it.
    const v = { action: "transfer", to: MERCHANT, usdc: pick(["0.01", "0.005", "0.0000001"]), wait: "12", key: "pinned", send: "real" };
    const hostile = { action: actions, to: targets, usdc: amounts, wait: ["", "1e9", "-1"], key: ["thief", "x"], send: ["REAL", "1", ""] };
    const names = Object.keys(v) as (keyof typeof v)[];
    let pairs: [string, unknown][] = names.map((k) => [k, v[k]]);
    let method = "POST";
    let headers: Record<string, string | undefined> = { [REAL_HEADER]: "real", "sec-fetch-site": pick([undefined, "same-origin"]) };
    const byUrl = r() < 0.5;
    for (let n = Math.floor(r() * 4); n > 0; n--) {
      const k = r() < 0.4 ? "usdc" : pick(names);
      const bad = pick(hostile[k]);
      const swap = (to: (y: unknown) => unknown) => { pairs = pairs.map(([x, y]) => [x, x === k ? to(y) : y]); };
      const how = Math.floor(r() * 7);
      if (how < 2) swap(() => bad);
      else if (how === 2 && !byUrl) swap((y) => (typeof y === "string" ? dress(y) : y));
      else if (how === 3) pairs.push([k, bad]); // the same name twice
      else if (how === 4) pairs.unshift([k, bad]);
      else if (how === 5) method = pick(["GET", "PUT", "HEAD", "post"]);
      else if (how === 6) headers = pick([{}, { [REAL_HEADER]: "Real" }, { [REAL_HEADER]: "real, real" }, { [REAL_HEADER]: "real", "sec-fetch-site": "cross-site" }]);
    }
    const res = await send(handler, {
      method,
      headers,
      // By URL the function's own parser runs. Otherwise the platform has parsed it, and a repeated name keeps its last value.
      url: byUrl ? `/api/try?${new URLSearchParams(pairs as [string, string][]).toString()}` : "/api/try",
      query: byUrl ? undefined : Object.fromEntries(pairs),
      ip: `198.51.${i >> 8}.${i & 255}`,
    });
    seen[res.status] = (seen[res.status] ?? 0) + 1;
    assert.ok([200, 400, 403, 405].includes(res.status), `${res.status} ${res.body}`);
    assert.doesNotMatch(res.body, new RegExp(`${pub.agentSecretHex}|node_modules|\\bat .*:\\d+:\\d+`), "no key, path or stack in an answer");
  }
  assert.ok(c.paid.length > rounds / 5, `the fuzz must reach the send step to mean anything (${c.paid.length})`);
  for (const p of c.paid) {
    assert.deepEqual({ contract: p.contract, method: p.method, from: p.from, to: p.to }, { contract: USDC, method: "transfer", from: PEPE, to: MERCHANT });
    assert.ok(p.amount >= 1n && p.amount <= REAL_MAX, `sent ${p.amount}`);
  }
  assert.ok(seen[400]! > rounds / 20 && seen[403]! > rounds / 20 && seen[405]! > rounds / 20, JSON.stringify(seen));
  if (process.env.FUZZ_ROUNDS) console.log(`fuzz: ${rounds} requests, answers ${JSON.stringify(seen)}, ${c.paid.length} sent, all to the merchant, largest ${Math.max(...c.paid.map((p) => Number(p.amount)))}`);
});

test("another website cannot make a visitor's browser send: no preflight is ever answered with a yes", async () => {
  const c = chain();
  const handler = tryHandler(pub, async () => {}, { server: c.server, pollMs: 0 });
  const query = { action: "transfer", to: MERCHANT, usdc: "0.01", send: "real" };
  for (const method of ["OPTIONS", "GET", "POST", "HEAD", "TRACE"]) {
    const r = await send(handler, { method, query, headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site", "access-control-request-method": "POST", "access-control-request-headers": REAL_HEADER } });
    assert.ok(!Object.keys(r.headers).some((h) => h.startsWith("access-control-")), method);
  }
  // What a form or a no-cors fetch can send: any of the three form types, never the header.
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
    assert.equal((await send(handler, { method: "POST", query, headers: { "content-type": type, origin: "null" } })).status, 403);
  }
  assert.equal(c.paid.length, 0);
});

test("100 visitors sending at the same moment never pass the day's cap together", { timeout: 20_000 }, async () => {
  const c = chain(true);
  const handler = tryHandler(pub, async () => {}, { server: c.server, pollMs: 0 });
  const query = { action: "transfer", to: MERCHANT, usdc: "0.01", send: "real" };
  const all = await Promise.all(Array.from({ length: 100 }, (_, i) => send(handler, { method: "POST", query, headers: { [REAL_HEADER]: "real" }, ip: `198.51.100.${i}` })));
  const sent = all.filter((r) => (r.json.real as { sent?: boolean } | undefined)?.sent);
  assert.equal(sent.length, Number(REAL_DAY_CAP / REAL_MAX));
  assert.equal(c.paid.reduce((n, p) => n + p.amount, 0n), REAL_DAY_CAP);
  assert.equal(new Set(sent.map((r) => (r.json.real as { hash: string }).hash)).size, sent.length, "each has its own transaction");
  // The rest are told why, and none claims a send.
  for (const r of all) if (!sent.includes(r)) assert.match(String((r.json.real as { note: string }).note), /paused until 00:00 UTC.*Simulated instead/);
});

test("other IP headers do not buy more tries: only x-forwarded-for, which Vercel overwrites, names a visitor", async () => {
  const c = chain();
  const handler = tryHandler(pub, async () => {}, { server: c.server, pollMs: 0 });
  const forged = (i: number) => ({ "x-real-ip": `10.0.0.${i}`, forwarded: `for=10.0.0.${i}`, "x-client-ip": `10.0.0.${i}`, "cf-connecting-ip": `10.0.0.${i}`, "true-client-ip": `10.0.0.${i}` });
  const codes: number[] = [];
  for (let i = 0; i <= TRIES_PER_MINUTE; i++) codes.push((await send(handler, { method: "GET", query: { action: "open" }, headers: forged(i) })).status);
  assert.deepEqual([codes.filter((x) => x === 200).length, codes.at(-1)], [TRIES_PER_MINUTE, 429]);
  const query = { action: "transfer", to: MERCHANT, usdc: "0.01", send: "real" };
  for (let i = 0; i < 6; i++) await send(handler, { method: "POST", query, headers: { ...forged(i), [REAL_HEADER]: "real" }, ip: "203.0.113.9, 10.0.0.1" });
  assert.equal(c.paid.length, REAL_SENDS_PER_MINUTE);
});
