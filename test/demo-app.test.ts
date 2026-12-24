/** The demo's routes with a fake Pepe: attacks wait for answers, skipped attacks are "not run", reclaim lists every channel. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import type { Pepe, ReclaimResult } from "../src/agent/pepe.ts";
import { BUSY, createDemo, type DemoProvider } from "../src/demo/app.ts";
import { ATTACKS, type AttackDef, type AttackResult, type ControlDef } from "../src/demo/attacks.ts";
import type { Actors } from "../src/lib/actors.ts";
import type { ProviderMsg } from "../src/lib/protocol.ts";

const a = { dep: { channelGuard: "CGUARD", provider: "GPROV" } } as unknown as Actors;
const providers = [{ id: "a", label: "Provider A", path: "/", p: { address: "GPROV", llm: { name: "mock" } } }] as unknown as DemoProvider[];
const channel = { channel: "CCHAN", provider: "GPROV", commitmentPublicHex: "", signed: "0", status: "open", createdAt: 0 };

async function demo(pepe: Partial<Pepe>, attacks: AttackDef[], run: (base: string, d: ReturnType<typeof createDemo>) => Promise<void>, controls: ControlDef[] = []) {
  const d = createDemo({ a, pepe: pepe as Pepe, providers, port: 0, host: "0.0.0.0", attacks, controls });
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
    const answer = await fetch(`${base}/api/ask?prompt=hi`);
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
    const r = await fetch(`${base}/api/reclaim`);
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
  const d = createDemo({ a, pepe: pepe as Pepe, providers: priced, port: 0, host: "0.0.0.0", attacks: [], controls: [] });
  await new Promise<void>((r) => d.http.listen(0, "127.0.0.1", r));
  try {
    const body = await (await fetch(`http://127.0.0.1:${(d.http.address() as AddressInfo).port}/api/ask?prompt=hi`)).text();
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
