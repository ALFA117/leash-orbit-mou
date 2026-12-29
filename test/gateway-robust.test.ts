/** The gateway keeps serving when apps hang up early or a provider goes quiet. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Networks, StrKey } from "@stellar/stellar-sdk";
import { WebSocketServer } from "ws";
import { CancelledError, Pepe, type SavedChannel } from "../src/agent/pepe.ts";
import { createGateway, payWithPepe, type Pay } from "../src/gateway/gateway.ts";
import type { AgentActors } from "../src/lib/actors.ts";
import { CommitmentSigner } from "../src/lib/channel.ts";
import type { AgentMsg, ProviderMsg } from "../src/lib/protocol.ts";
import { fakeProvider, world } from "./protocol-harness.ts";

process.env.LEASH_DATA_DIR = mkdtempSync(join(tmpdir(), "leash-robust-"));
const hi = [{ role: "user" as const, content: "hi" }];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A provider that answers "hello" for 1 token, or says nothing at all when `silent()` is true. */
function provider(silent: () => boolean = () => false) {
  const wss = new WebSocketServer({ port: 0 });
  let opens = 0;
  wss.on("connection", (ws) =>
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw)) as AgentMsg;
      if (m.type !== "open") return;
      opens++;
      if (silent()) return;
      const send = (x: ProviderMsg) => ws.send(JSON.stringify(x));
      send({ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "test", paid: m.resume?.amount ?? "0" });
      send({ type: "tokens", text: "hello", tokens: 1, owed: String(BigInt(m.resume?.amount ?? "0") + 1000n) });
      send({ type: "done", outputTokens: 1, owed: String(BigInt(m.resume?.amount ?? "0") + 1000n) });
    }),
  );
  return { url: `ws://localhost:${(wss.address() as AddressInfo).port}`, opens: () => opens, close: () => {
      for (const c of wss.clients) c.terminate();
      wss.close();
    },
  };
}

function pepeAndChannel() {
  const s = CommitmentSigner.random();
  const pepe = new Pepe({ sb: { passphrase: Networks.TESTNET }, dep: { provider: "GTEST" }, commitment: s } as unknown as AgentActors);
  const c: SavedChannel = { channel: StrKey.encodeContract(Buffer.alloc(32, 3)), provider: "GTEST", commitmentPublicHex: s.publicHex, signed: "0", status: "open", createdAt: Date.now() };
  pepe.book.put(c);
  return { pepe, c };
}

async function gateway(pay: Pay, run: (post: (signal?: AbortSignal) => Promise<Response>) => Promise<void>) {
  const server = createGateway({ pay });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (signal?: AbortSignal) =>
    fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: hi, max_tokens: 5 }), signal });
  try {
    await run(post);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test("Pepe sends and signs nothing for a request that was cancelled before it started", async () => {
  const p = provider();
  const { pepe, c } = pepeAndChannel();
  const gone = new AbortController();
  gone.abort();
  await assert.rejects(pepe.ask(p.url, c, "hi", 5, { signal: gone.signal }), (e: unknown) => e instanceof CancelledError && e.partial.paid === 0n && e.partial.tokens === 0);
  await sleep(50);
  assert.equal(p.opens(), 0);
  p.close();
});

test("an app that hangs up while Pepe opens or tops up its channel does not bring the gateway down", async () => {
  const p = provider();
  const { pepe, c } = pepeAndChannel();
  // Like `pnpm gateway`: a slow ensureChannel (an open on testnet), then the real ask.
  const pay: Pay = async (m, max, onText, signal) => {
    await sleep(300);
    return pepe.ask(p.url, pepe.current("GTEST") ?? c, m, max, { onText, signal });
  };
  await gateway(pay, async (post) => {
    await assert.rejects(post(AbortSignal.timeout(100)));
    await sleep(400);
    const r = await post();
    assert.equal(r.status, 200);
    assert.equal(((await r.json()) as { choices: { message: { content: string } }[] }).choices[0]?.message.content, "hello");
  });
  assert.equal(p.opens(), 1, "only the second request reached the provider");
  p.close();
});

test("payWithPepe stops after the channel is ready if the app has gone meanwhile", async () => {
  let asked = 0;
  const c = { channel: "C", provider: "G" } as SavedChannel;
  const fake = {
    expectedPrice: () => 1000n,
    ensureChannel: async () => {
      await sleep(200);
      return c;
    },
    ask: async () => {
      asked++;
      throw new Error("not reached");
    },
  } as unknown as Pepe;
  const gone = new AbortController();
  setTimeout(() => gone.abort(), 50);
  await assert.rejects(payWithPepe(fake, "ws://x", 1n)(hi, 5, () => {}, gone.signal), (e: unknown) => e instanceof CancelledError && e.partial.paid === 0n);
  assert.equal(asked, 0);
});

test("a provider that goes silent is dropped after the idle time, and the next request is served", async () => {
  let first = true;
  const p = provider(() => {
    const quiet = first;
    first = false;
    return quiet;
  });
  const { pepe, c } = pepeAndChannel();
  const t0 = Date.now();
  await assert.rejects(pepe.ask(p.url, c, "hi", 5, { idleMs: 300 }), /went silent/);
  const took = Date.now() - t0;
  assert.ok(took >= 250 && took < 2_000, `gave up after ${took} ms`);
  p.close();

  // Through the gateway, with the idle time from LEASH_IDLE_MS.
  first = true;
  const q = provider(() => {
    const quiet = first;
    first = false;
    return quiet;
  });
  process.env.LEASH_IDLE_MS = "300";
  try {
    const pay: Pay = (m, max, onText, signal) => pepe.ask(q.url, pepe.current("GTEST") ?? c, m, max, { onText, signal });
    await gateway(pay, async (post) => {
      const [silent, next] = await Promise.all([post(), sleep(20).then(() => post())]);
      assert.equal(silent.status, 502);
      assert.match(((await silent.json()) as { error: { message: string } }).error.message, /went silent/);
      assert.equal(next.status, 200, "the request waiting behind it is served");
    });
  } finally {
    delete process.env.LEASH_IDLE_MS;
    q.close();
  }
});

test("the gateway shows the old debt it paid apart, and after a good answer it does not check the provider again at once", async () => {
  const w = world();
  const pepe = w.pepe();
  const p = fakeProvider((send, open) => {
    const s = BigInt(open.resume?.amount ?? 0);
    const first = s === 0n;
    for (const m of [{ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "m", paid: String(s), unpaid: first ? "20000" : "0" }, { type: "tokens", text: "abcde", tokens: 1, owed: String(s + (first ? 21_000n : 1_000n)) }, { type: "done", outputTokens: 1, owed: "0" }]) send(m);
  });
  let checks = 0;
  const g = createGateway({ pay: payWithPepe(pepe, p.url, 5_000_000n, () => {}, async () => void checks++) });
  await new Promise<void>((r) => g.listen(0, "127.0.0.1", r));
  const u = `http://127.0.0.1:${(g.address() as AddressInfo).port}`;
  const ask = async () => (await (await fetch(`${u}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ max_tokens: 5, messages: [{ role: "user", content: "x" }] }) })).json()) as { leash: Record<string, string> };
  const { leash } = await ask();
  assert.equal(Number(leash.paid_usdc), 0.0001);
  assert.equal(Number(leash.settled_usdc), 0.002);
  await ask();
  assert.equal(checks, 1, "one check for two answers in a row");
  const all = (await (await fetch(`${u}/leash`)).json()) as Record<string, string>;
  assert.equal(Number(all.paid_usdc) + Number(all.settled_usdc), Number(pepe.current()?.signed) / 1e7, "what it shows is what Pepe signed");
  g.close();
  p.close();
  w.close();
});

test("before the first answer the gateway asks for one deposit at most, however high Pepe's price cap is", async () => {
  const c = { channel: "C", provider: "G" } as SavedChannel;
  const asked: bigint[] = [];
  let price = 100_000n; // Pepe's cap, until the provider has said its price
  let known = false;
  const fake = {
    expectedPrice: () => price,
    knowsPrice: () => known,
    ensureChannel: async (_deposit: bigint, _provider: unknown, _log: unknown, atLeast: bigint) => {
      asked.push(atLeast);
      return c;
    },
    ask: async () => {
      if (!known) {
        price = 20_000n;
        known = true;
        throw new Error("the provider hung up"); // it had said its price: a failed answer is enough
      }
      return { text: "", tokens: 0, vouchers: 0, paid: 0n, model: "m", finish: "stop" };
    },
  } as unknown as Pepe;
  const pay = payWithPepe(fake, "ws://x", 5_000_000n);
  const go = (maxTokens: number) => pay(hi, maxTokens, () => {}, new AbortController().signal);
  await assert.rejects(go(512), /hung up/); // 51.2 million at the cap: ten deposits, for an answer that may cost far less
  await go(512); // 10.24 million at the real price: all of it, so a long answer is not cut
  await go(5);
  assert.deepEqual(asked, [5_000_000n, 10_240_000n, 100_000n]);
  // A small first answer does not ask for more than it needs.
  price = 1_000n;
  known = false;
  asked.length = 0;
  await assert.rejects(go(5), /hung up/);
  assert.deepEqual(asked, [5_000n]);
});
