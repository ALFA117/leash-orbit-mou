/** The demo's routes with a fake Pepe: attacks wait for answers, skipped attacks are "not run", reclaim lists every channel. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StrKey } from "@stellar/stellar-sdk";
import { WebSocketServer } from "ws";
import { fakeChain } from "./fake-chain.ts";
import { Pepe, type ReclaimResult } from "../src/agent/pepe.ts";
import { BUSY, createDemo, NOTHING_TO_CASH, type DemoProvider } from "../src/demo/app.ts";
import { ATTACK_MAX_TOKENS, ATTACK_PROMPT, ATTACKS, type AttackDef, type AttackResult, type ControlDef } from "../src/demo/attacks.ts";
import type { Actors } from "../src/lib/actors.ts";
import { CommitmentSigner } from "../src/lib/channel.ts";
import type { ProviderMsg } from "../src/lib/protocol.ts";
import { SorobanError } from "../src/lib/soroban.ts";

/** What the chain answers: the attacks and controls take the owner's limits from there. */
const read = async () => ({ providers: [], daily_limit: 50_000_000n, merchants: ["GSHOP"], max_payment: 1_000_000n });
const a = { dep: { channelGuard: "CGUARD", provider: "GPROV", pepeAccount: StrKey.encodeContract(Buffer.alloc(32, 1)), ruleId: 1, agentRuleId: 1 }, sb: { read } } as unknown as Actors;
const providers = [{ id: "a", label: "Provider A", path: "/", p: { address: "GPROV", llm: { name: "mock" } } }] as unknown as DemoProvider[];
const channel = { channel: "CCHAN", provider: "GPROV", commitmentPublicHex: "", signed: "0", status: "open", createdAt: 0 };

/** Every fake Pepe: no channel yet, 10 base units a token, 2 a character of the prompt. */
const prices: Partial<Pepe> = { checkAnnounced: () => {}, current: () => undefined, expectedPrice: () => 10n, expectedInputCost: (p) => BigInt(String(p).length) * 2n };

async function demo(pepe: Partial<Pepe>, attacks: AttackDef[], run: (base: string, d: ReturnType<typeof createDemo>) => Promise<void>, controls: ControlDef[] = []) {
  const d = createDemo({ a, pepe: { ...prices, ...pepe } as Pepe, providers, port: 0, host: "0.0.0.0", attacks, controls });
  await new Promise<void>((r) => d.http.listen(0, "127.0.0.1", r));
  try {
    await run(`http://127.0.0.1:${(d.http.address() as AddressInfo).port}`, d);
  } finally {
    d.http.closeAllConnections();
    d.http.close();
  }
}

const result = (def: AttackDef, over: Partial<AttackResult> = {}): AttackResult => ({ id: def.id, title: def.title, who: def.who, blocked: true, by: "test", detail: "", ...over });

test("an attack sent while an answer streams gets 409 and is not run; after the answer it runs", { timeout: 5000 }, async () => {
  let release!: () => void;
  const streaming = new Promise<void>((r) => (release = r));
  let runs = 0;
  const acknowledged: bigint[] = [];
  const atk: AttackDef = { id: "x", title: "X", who: "agent", run: async () => {
    runs++;
    return result(atk, { unpaid: "7" });
  } };
  const pepe: Partial<Pepe> = {
    current: () => undefined,
    ensureChannel: async () => channel as never,
    ask: async (_u, _c, _p, _m, ev) => {
      ev?.onText?.("hi");
      await streaming;
      return { text: "hi", tokens: 1, vouchers: 1, paid: 1n, model: "mock", finish: "stop" };
    },
    acknowledge: (_p, n) => void acknowledged.push(n),
  };
  await demo(pepe, [atk], async (base) => {
    const answer = await fetch(`${base}/api/ask?prompt=hi`, { method: "POST" });
    const reader = answer.body!.getReader();
    await reader.read(); // the stream has started: Pepe's channel is in use
    const busy = await fetch(`${base}/api/attack/x`, { method: "POST" });
    assert.equal(busy.status, 409);
    assert.deepEqual(await busy.json(), { error: BUSY });
    assert.equal(runs, 0, "the attack never touched the channel");
    release();
    while (!(await reader.read()).done);
    const ok = await fetch(`${base}/api/attack/x`, { method: "POST" });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as AttackResult).blocked, true);
    assert.equal(runs, 1);
    assert.deepEqual(acknowledged, [7n]);
  });
});

test("an attack is held while another attack runs, and ensureChannel runs inside the busy flag", { timeout: 5000 }, async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let ensures = 0;
  const atk: AttackDef = { id: "x", title: "X", who: "agent", run: async () => result(atk) };
  const pepe: Partial<Pepe> = {
    ensureChannel: async () => {
      ensures++;
      await gate;
      return channel as never;
    },
    acknowledge: () => {},
  };
  await demo(pepe, [atk], async (base) => {
    const first = fetch(`${base}/api/attack/x`, { method: "POST" });
    while (ensures === 0) await new Promise((r) => setTimeout(r, 5));
    const second = await fetch(`${base}/api/attack/x`, { method: "POST" });
    assert.equal(second.status, 409);
    assert.equal(ensures, 1, "the refused attack did not open or top up a channel either");
    release();
    assert.equal((await first).status, 200);
  });
});

test("reclaim lists the close and refund of every channel it reclaimed", { timeout: 5000 }, async () => {
  const one = (channel: string, n: string): ReclaimResult => ({ channel, closeTx: `close${n}`, refundTx: `refund${n}`, refunded: 1n, providerTook: 0n });
  const pepe: Partial<Pepe> = { reclaim: async () => ({ ...one("CAAA", "1"), refunded: 2n, channels: [one("CAAA", "1"), one("CBBB", "2")] }) };
  await demo(pepe, [], async (base, d) => {
    const r = await fetch(`${base}/api/reclaim`, { method: "POST" });
    assert.match(await r.text(), /event: done/);
    assert.deepEqual(d.txs.map((t) => t.hash).sort(), ["close1", "close2", "refund1", "refund2"]);
  });
});

/** A provider that refuses an open at once with the given error, before `ready`. */
async function refusingAtOnce(reason: string, run: (url: string) => Promise<void>) {
  const wss = new WebSocketServer({ port: 0 });
  wss.on("connection", (ws) => ws.on("message", () => ws.send(JSON.stringify({ type: "error", reason } satisfies ProviderMsg))));
  try {
    await run(`ws://localhost:${(wss.address() as AddressInfo).port}`);
  } finally {
    wss.close();
  }
}

/** A provider that answers an open with `ready` and then the given error. */
async function refusing(reason: string, run: (url: string) => Promise<void>) {
  const wss = new WebSocketServer({ port: 0 });
  wss.on("connection", (ws) =>
    ws.on("message", () => {
      const send = (m: ProviderMsg) => ws.send(JSON.stringify(m));
      send({ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "test", paid: "0" });
      send({ type: "tokens", text: "hello there", tokens: 3, owed: "3000" });
      send({ type: "error", reason });
    }),
  );
  try {
    await run(`ws://localhost:${(wss.address() as AddressInfo).port}`);
  } finally {
    wss.close();
  }
}

test("stop-paying: a provider that refuses for another reason (channel in use) makes the attack 'not run', not 'got through'", { timeout: 5000 }, async () => {
  const atk = ATTACKS.find((x) => x.id === "stop-paying")!;
  await refusing("channel already in use", async (providerUrl) => {
    const r = await atk.run(a, { channel: "CCHAN", providerUrl });
    assert.equal(r.notRun, true);
    assert.equal(r.blocked, false);
    assert.equal(r.by, "not run");
    assert.equal(r.unpaid, "3000", "the tokens it got are still acknowledged");
  });
  await refusing("payment stopped: 3 tokens still unpaid", async (providerUrl) => {
    const r = await atk.run(a, { channel: "CCHAN", providerUrl });
    assert.equal(r.blocked, true);
    assert.equal(r.notRun, undefined);
  });
  // A second run on the same channel: the credit window is still used, so nothing streams.
  await refusingAtOnce("32 tokens are still unpaid on this channel", async (providerUrl) => {
    const r = await atk.run(a, { channel: "CCHAN", providerUrl });
    assert.equal(r.blocked, true);
    assert.equal(r.unpaid, "0");
    assert.match(r.detail, /already had 32 unpaid tokens from an earlier stream .*, so the provider refused at once/);
    assert.doesNotMatch(r.detail, /Pepe got 0 unpaid tokens/);
  });
  const skipped = await atk.run(a, {});
  assert.equal(skipped.notRun, true);
});

test("every local file the page links to is served, subtitles included", { timeout: 5000 }, async () => {
  const html = readFileSync(join(import.meta.dirname, "..", "web", "index.html"), "utf8");
  const paths = [...new Set([...html.matchAll(/(?:src|href|poster)="(\/[^"#?]+)"/g)].map((m) => m[1]!))];
  assert.ok(paths.includes("/demo.vtt"), "the page asks for /demo.vtt");
  await demo({}, [], async (base) => {
    for (const p of paths) assert.equal((await fetch(base + p)).status, 200, p);
    const vtt = await fetch(`${base}/demo.vtt`);
    assert.match(vtt.headers.get("content-type") ?? "", /^text\/vtt/);
    assert.match(await vtt.text(), /^WEBVTT/);
  });
});

test("the page shows a not-run attack as a neutral 'Not run', never as 'Got through'", () => {
  const html = readFileSync(join(import.meta.dirname, "..", "web", "index.html"), "utf8");
  const pick = (name: string) => html.match(new RegExp(`const ${name} = \\(r\\) => [^\\n]+`))?.[0];
  const src = [pick("stampFor"), pick("stateClass")];
  assert.ok(src.every(Boolean), "the attack-card helpers are still in web/index.html");
  const { stampFor, stateClass } = new Function("icon", `${src.join("\n")}; return { stampFor, stateClass };`)((n: string) => `[${n}]`) as { stampFor: (r: object) => string; stateClass: (r: object) => string };
  assert.equal(stampFor({ notRun: true, blocked: false }), "Not run");
  assert.equal(stateClass({ notRun: true, blocked: false }), "");
  assert.equal(stampFor({ blocked: false }), "[x]Got through");
  assert.equal(stampFor({ notRun: true, otherRefusal: true, blocked: false }), "Other refusal");
  assert.equal(stateClass({ notRun: true, otherRefusal: true, blocked: false }), "");
  assert.equal(stateClass({ blocked: true }), "blocked");
});

test("controls are listed apart from the attacks and run without Pepe's channel", { timeout: 5000 }, async () => {
  let ensures = 0;
  const ctl: ControlDef = { id: "c", title: "Control, not an attack", run: async () => ({ id: "c", title: "Control, not an attack", allowed: true, by: "channel-guard allowed it", detail: "" }) };
  const atk: AttackDef = { id: "x", title: "X", who: "agent", run: async () => result(atk) };
  const pepe: Partial<Pepe> = {
    ensureChannel: async () => {
      ensures++;
      return channel as never;
    },
  };
  await demo(
    pepe,
    [atk],
    async (base) => {
      assert.deepEqual(await (await fetch(`${base}/api/attacks`)).json(), [{ id: "x", title: "X", who: "agent" }]);
      assert.deepEqual(await (await fetch(`${base}/api/controls`)).json(), [{ id: "c", title: "Control, not an attack" }]);
      const r = await fetch(`${base}/api/control/c`, { method: "POST" });
      assert.equal(r.status, 200);
      assert.equal(((await r.json()) as { allowed: boolean }).allowed, true);
      assert.equal(ensures, 0, "a control needs no channel");
      assert.equal((await fetch(`${base}/api/control/nope`, { method: "POST" })).status, 404);
    },
    [ctl],
  );
});

test("the voucher event carries the provider's price, and the page counts what this answer paid with it", { timeout: 5000 }, async () => {
  const priced = [{ id: "a", label: "Provider A", path: "/", p: { address: "GPROV", llm: { name: "mock" }, pricePerToken: 3n } }] as unknown as DemoProvider[];
  const pepe: Partial<Pepe> = {
    current: () => undefined,
    ensureChannel: async () => channel as never,
    ask: async (_u, _c, _p, _m, ev) => {
      // The channel already held 500 base units of earlier answers; this voucher adds 4 tokens at 3.
      ev?.onVoucher?.(512n, 4, 0.5);
      return { text: "hi", tokens: 4, vouchers: 1, paid: 12n, model: "mock", finish: "stop" };
    },
  };
  const d = createDemo({ a, pepe: { ...prices, ...pepe } as Pepe, providers: priced, port: 0, host: "0.0.0.0", attacks: [], controls: [] });
  await new Promise<void>((r) => d.http.listen(0, "127.0.0.1", r));
  try {
    const body = await (await fetch(`http://127.0.0.1:${(d.http.address() as AddressInfo).port}/api/ask?prompt=hi`, { method: "POST" })).text();
    const voucher = JSON.parse(body.match(/event: voucher\ndata: (.+)\n/)![1]!) as { amount: string; tokens: number; ms: number; price: string };
    assert.deepEqual(voucher, { amount: "512", tokens: 4, ms: 0.5, price: "3" });
    const html = readFileSync(join(import.meta.dirname, "..", "web", "index.html"), "utf8");
    const src = html.match(/const paidBefore = \(v\) => [^\n]+/)?.[0];
    assert.ok(src, "the page's paidBefore helper is still in web/index.html");
    const paidBefore = new Function(`${src}; return paidBefore;`)() as (v: object) => number;
    assert.equal(paidBefore(voucher), 500, "512 minus 4 tokens at 3");
    assert.equal(paidBefore({ amount: "5000", tokens: 4 }), 1000, "no price from an older server: 1000 per token");
  } finally {
    d.http.closeAllConnections();
    d.http.close();
  }
});

test("a plain GET never spends: /api/ask and /api/reclaim answer only POST", { timeout: 5000 }, async () => {
  const calls: string[] = [];
  const pepe: Partial<Pepe> = {
    current: () => undefined,
    ensureChannel: async () => { calls.push("ensureChannel"); return channel as never; },
    ask: async () => { calls.push("ask"); return { text: "", tokens: 0, vouchers: 0, paid: 0n, model: "mock", finish: "stop" }; },
    reclaim: async () => { calls.push("reclaim"); return { channel: "C", refunded: 0n, providerTook: 0n }; },
  };
  await demo(pepe, [], async (base) => {
    // An <img> on another site, in a browser too old to send Sec-Fetch-Site: a GET with no telling header.
    for (const path of ["/api/ask?prompt=hi", "/api/reclaim"]) {
      const r = await fetch(base + path);
      assert.equal(r.status, 405, path);
      assert.equal(r.headers.get("allow"), "POST");
      assert.match(((await r.json()) as { error: string }).error, /answers only POST/);
    }
    assert.deepEqual(calls, []);
    // The same browser cannot POST from another site: a cross-origin POST always carries its Origin.
    assert.equal((await fetch(`${base}/api/ask?prompt=hi`, { method: "POST", headers: { origin: "https://evil.example" } })).status, 403);
    assert.deepEqual(calls, []);
    await (await fetch(`${base}/api/ask?prompt=hi`, { method: "POST" })).text();
    assert.deepEqual(calls, ["ensureChannel", "ask"]);
  });
});

test("a bad ?max is refused before any channel is opened", { timeout: 5000 }, async () => {
  let ensures = 0;
  const asked: number[] = [];
  const pepe: Partial<Pepe> = {
    current: () => undefined,
    ensureChannel: async () => { ensures++; return channel as never; },
    ask: async (_u, _c, _p, max) => { asked.push(max); return { text: "", tokens: 0, vouchers: 0, paid: 0n, model: "mock", finish: "stop" }; },
  };
  await demo(pepe, [], async (base) => {
    for (const max of ["abc", "0", "-5", "1.5", "", "Infinity"]) {
      const r = await fetch(`${base}/api/ask?prompt=hi&max=${max}`, { method: "POST" });
      assert.equal(r.status, 400, `max=${max}`);
      assert.match(((await r.json()) as { error: string }).error, /max must be a whole number/);
    }
    assert.equal(ensures, 0);
    // A refused request leaves the channel free, and a large max is still cut to 1500.
    assert.equal((await fetch(`${base}/api/ask?prompt=hi&max=9999`, { method: "POST" })).status, 200);
    await (await fetch(`${base}/api/ask?prompt=hi`, { method: "POST" })).text();
    assert.deepEqual(asked, [1500, 300]);
  });
});

test("the demo asks for a channel that can pay the whole answer, prompt included, like the gateway", { timeout: 5000 }, async () => {
  const needs: (bigint | undefined)[] = [];
  const atk: AttackDef = { id: "x", title: "X", who: "agent", run: async () => result(atk) };
  const pepe: Partial<Pepe> = {
    current: () => undefined,
    ensureChannel: async (_d, _p, _l, atLeast) => { needs.push(atLeast); return channel as never; },
    ask: async () => ({ text: "", tokens: 0, vouchers: 0, paid: 0n, model: "mock", finish: "stop" }),
  };
  await demo(pepe, [atk], async (base) => {
    await (await fetch(`${base}/api/ask?prompt=hello&max=100`, { method: "POST" })).text();
    await (await fetch(`${base}/api/attack/x`, { method: "POST" })).text();
  });
  assert.deepEqual(needs, [100n * 10n + 5n * 2n, BigInt(ATTACK_MAX_TOKENS) * 10n + BigInt(ATTACK_PROMPT.length) * 2n]);
});

test("an open or a top-up made for an answer or an attack is on the page's list (the real Pepe on a fake chain)", { timeout: 5000 }, async () => {
  process.env.LEASH_DATA_DIR = mkdtempSync(join(tmpdir(), "leash-demo-"));
  const s = CommitmentSigner.random();
  const { chain, dep, actors } = fakeChain({ pinned: s });
  const real = new Pepe(actors(s));
  real.ask = async () => ({ text: "", tokens: 0, vouchers: 0, paid: 0n, model: "mock", finish: "stop" });
  const atk: AttackDef = { id: "x", title: "X", who: "agent", run: async () => result(atk) };
  const d = createDemo({ a, pepe: real, providers: [{ id: "a", label: "Provider A", path: "/", p: { address: dep.provider, llm: { name: "mock" } } }] as unknown as DemoProvider[], port: 0, host: "127.0.0.1", attacks: [atk], controls: [] });
  await new Promise<void>((r) => d.http.listen(0, "127.0.0.1", r));
  const post = async (path: string) => (await fetch(`http://127.0.0.1:${(d.http.address() as AddressInfo).port}${path}`, { method: "POST" })).text();
  /** Leaves 1 base unit in the channel, too little for any answer. */
  const useUp = () => {
    const c = real.current()!;
    real.book.patch(c.channel, { signed: (chain.channels.get(c.channel)!.deposited - 1n).toString() });
  };
  const labels = () => d.txs.map((t) => t.label.replace(" (through channel-guard)", ""));
  try {
    await post("/api/attack/x");
    assert.deepEqual(labels(), ["Pepe opens a channel to Provider A"], "an attack's open is listed too");
    await post("/api/ask?prompt=hi");
    assert.equal(d.txs.length, 1, "enough left: no transaction");
    useUp();
    await post("/api/ask?prompt=hi");
    useUp();
    await post("/api/attack/x");
    assert.deepEqual(labels(), ["Pepe tops up its channel to Provider A", "Pepe tops up its channel to Provider A", "Pepe opens a channel to Provider A"]);
    assert.deepEqual(chain.invokes.map((i) => i.method), ["open", "top_up", "top_up"]);
    assert.equal(new Set(d.txs.map((t) => t.hash)).size, 3);
    assert.ok(d.txs.every((t) => /^[0-9a-f]{64}$/.test(t.hash)));
  } finally {
    d.http.closeAllConnections();
    d.http.close();
  }
});

test("cash out with nothing to cash is a clear 400, and no close is tried", { timeout: 5000 }, async () => {
  let best: { amount: bigint } | undefined;
  let closes = 0;
  const p = { address: "GPROV", llm: { name: "mock" }, bestVoucher: () => best, close: async () => { closes++; return { hash: "h", ledger: 1, returnValue: undefined }; } };
  let open = false;
  const pepe = { ...prices, current: () => (open ? channel : undefined) } as unknown as Pepe;
  const d = createDemo({ a, pepe, providers: [{ id: "a", label: "Provider A", path: "/", p }] as unknown as DemoProvider[], port: 0, host: "127.0.0.1", attacks: [], controls: [] });
  await new Promise<void>((r) => d.http.listen(0, "127.0.0.1", r));
  const cash = async () => {
    const r = await fetch(`http://127.0.0.1:${(d.http.address() as AddressInfo).port}/api/close`, { method: "POST" });
    return { status: r.status, body: (await r.json()) as { error?: string; hash?: string } };
  };
  try {
    assert.equal((await cash()).status, 400, "no channel at all");
    // An attack opened the channel before the first question: the provider holds no voucher.
    open = true;
    const r = await cash();
    assert.equal(r.status, 400);
    assert.equal(r.body.error, NOTHING_TO_CASH);
    assert.match(NOTHING_TO_CASH, /Ask one question first/);
    assert.equal(closes, 0);
    best = { amount: 5n };
    assert.equal((await cash()).body.hash, "h");
    assert.equal(closes, 1);
  } finally {
    d.http.closeAllConnections();
    d.http.close();
  }
});

test("the page reads the paid stream from a POST: events in order, split anywhere, and every way it can fail", async () => {
  const html = readFileSync(join(import.meta.dirname, "..", "web", "index.html"), "utf8");
  assert.doesNotMatch(html, /new EventSource/, "EventSource can only GET");
  const src = html.match(/async function postStream\([\s\S]*?\n}\n/)?.[0];
  assert.ok(src, "postStream is in web/index.html");
  type Read = (url: string, on: Record<string, (d: unknown) => void>) => Promise<void>;
  const withBody = (chunks: string[], status = 200) => {
    const methods: string[] = [];
    const f = async (_u: string, o: { method: string }) => {
      methods.push(o.method);
      return new Response(new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(new TextEncoder().encode(x)); c.close(); } }), { status });
    };
    return { read: new Function("fetch", `${src}; return postStream;`)(f) as Read, methods };
  };
  const seen: unknown[] = [];
  const on = { text: (d: unknown) => seen.push(d), done: (d: unknown) => seen.push(d) };
  const ok = withBody(['event: te', 'xt\ndata: "a\\n\\nb"\n', '\nevent: text\ndata: "c"\n\nevent: done\ndata: {"tokens":2}\n\n']);
  await ok.read("/api/ask", on);
  assert.deepEqual(seen, ["a\n\nb", "c", { tokens: 2 }]);
  assert.deepEqual(ok.methods, ["POST"]);
  await assert.rejects(withBody(['event: error\ndata: "Blocked by channel-guard"\n\n']).read("/x", on), /Blocked by channel-guard/);
  await assert.rejects(withBody(['event: text\ndata: "a"\n\n']).read("/x", on), /Lost the connection/);
  await assert.rejects(withBody(['{"error":"busy: later"}'], 409).read("/x", on), /busy: later/);
});

test("an owner action the network lost is an error, never shown as blocked; a contract's refusal is shown as one", { timeout: 5000 }, async () => {
  const guard = StrKey.encodeContract(Buffer.alloc(32, 9));
  let thrown: Error = new Error("fetch failed");
  const actors = { ...a, dep: { ...a.dep, channelGuard: guard }, sb: { read, invoke: async () => { throw thrown; } } } as unknown as Actors;
  const d = createDemo({ a: actors, pepe: prices as Pepe, providers, port: 0, host: "0.0.0.0", attacks: [], controls: [] });
  await new Promise<void>((r) => d.http.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(d.http.address() as AddressInfo).port}`;
  try {
    // The RPC did not answer; then: sent, but the RPC lost track of the transaction.
    for (const e of [new Error("fetch failed"), new SorobanError("tx not found after 60 s", "ab".repeat(32))]) {
      thrown = e;
      for (const path of ["/api/limit?usdc=5&as=agent", "/api/freeze?on=0&as=agent"]) {
        const r = await fetch(base + path, { method: "POST" });
        assert.equal(r.status, 502, path);
        assert.ok(((await r.json()) as { error: string }).error, path);
      }
    }
    thrown = new SorobanError("HostError: Error(Contract, #4114)", undefined, [{ code: 4114, contract: guard }]);
    const r = await fetch(`${base}/api/freeze?on=0&as=agent`, { method: "POST" });
    assert.equal(r.status, 200);
    assert.match(((await r.json()) as { by: string }).by, /channel-guard #4114/);
  } finally {
    d.http.closeAllConnections();
    d.http.close();
  }
});

test("stop-paying: a provider that goes silent ends the attack as 'not run', so the demo is free again", { timeout: 5000 }, async () => {
  const atk = ATTACKS.find((x) => x.id === "stop-paying")!;
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "m", paid: "0", unpaid: "0" }));
    ws.send(JSON.stringify({ type: "tokens", text: "abc", tokens: 20, owed: "20000" }));
  });
  process.env.LEASH_IDLE_MS = "100";
  try {
    const r = await atk.run(a, { channel: "CCHAN", providerUrl: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}` });
    assert.equal(r.notRun, true);
    assert.equal(r.blocked, false);
    assert.match(r.detail, /the provider went silent for 0\.1 s/);
    assert.equal(r.unpaid, "20000", "the tokens that came are acknowledged");
  } finally {
    delete process.env.LEASH_IDLE_MS;
    for (const c of wss.clients) c.terminate();
    wss.close();
  }
});

test("a price above Pepe's caps stops a question and an attack before any deposit", { timeout: 5000 }, async () => {
  let deposits = 0;
  let runs = 0;
  const atk: AttackDef = { id: "x", title: "X", who: "agent", run: async () => {
    runs++;
    return result(atk);
  } };
  const pepe: Partial<Pepe> = {
    checkAnnounced: () => {
      throw new Error("the provider asks 5000 per token, more than the 1000 Pepe accepts; no channel was opened or topped up");
    },
    ensureChannel: async () => {
      deposits++;
      return channel as never;
    },
  };
  await demo(pepe, [atk], async (base) => {
    assert.match(await (await fetch(`${base}/api/ask?prompt=hi`, { method: "POST" })).text(), /asks 5000 per token/);
    assert.match(await (await fetch(`${base}/api/attack/x`, { method: "POST" })).text(), /asks 5000 per token/);
  });
  assert.equal(deposits, 0);
  assert.equal(runs, 0);
});

test("the demo reaches its own provider at the address it listens on", { timeout: 5000 }, async () => {
  for (const [host, want] of [["", "ws://localhost:4321"], ["0.0.0.0", "ws://localhost:4321"], ["::", "ws://localhost:4321"], ["127.0.0.1", "ws://127.0.0.1:4321"], ["::1", "ws://[::1]:4321"]] as const) {
    let seen: string | undefined;
    const atk: AttackDef = { id: "x", title: "X", who: "agent", run: async (_a, ctx) => {
      seen = ctx.providerUrl;
      return result(atk);
    } };
    const d = createDemo({ a, pepe: { ...prices, ensureChannel: async () => channel as never } as unknown as Pepe, providers, port: 4321, host, attacks: [atk], controls: [] });
    await new Promise<void>((r) => d.http.listen(0, "127.0.0.1", r));
    try {
      const { port } = d.http.address() as AddressInfo;
      // The demo only answers requests addressed to its own port, so the header names it.
      await new Promise<void>((done, fail) => request({ host: "127.0.0.1", port, path: "/api/attack/x", method: "POST", headers: { host: "localhost:4321" } }, (res) => res.resume().on("end", done)).on("error", fail).end());
      assert.equal(seen, want, host);
    } finally {
      d.http.closeAllConnections();
      d.http.close();
    }
  }
});
