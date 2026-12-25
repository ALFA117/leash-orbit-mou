/** Pepe against a dishonest provider, on a local WebSocket (no network needed). */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { Networks, StrKey } from "@stellar/stellar-sdk";
import { WebSocketServer } from "ws";
import { CancelledError, maxProviderMessageBytes, Pepe, type SavedChannel } from "../src/agent/pepe.ts";
import { CommitmentSigner, verifyVoucher } from "../src/lib/channel.ts";
import type { Actors } from "../src/lib/actors.ts";
import { fakeChain } from "./fake-chain.ts";
import type { AgentMsg, ProviderMsg } from "../src/lib/protocol.ts";

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.LEASH_DATA_DIR = mkdtempSync(join(tmpdir(), "leash-test-"));
const channel = StrKey.encodeContract(Buffer.alloc(32, 7));
const fakeActors = { sb: { passphrase: Networks.TESTNET }, dep: { provider: "GTEST" } } as unknown as Actors;
/** Pepe whose voucher key is `s`. */
const pepeWith = (s: CommitmentSigner, maxPrice?: bigint) => new Pepe({ ...fakeActors, commitment: s } as Actors, maxPrice);

const servers: WebSocketServer[] = [];
// A failed test does not reach its own close(): without this, its server would keep the run from ending.
after(() => {
  for (const wss of servers) {
    for (const c of wss.clients) c.terminate();
    wss.close();
  }
});

function provider(script: (send: (m: ProviderMsg) => void, got: AgentMsg[]) => void) {
  const wss = new WebSocketServer({ port: 0 });
  servers.push(wss);
  const got: AgentMsg[] = [];
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw)) as AgentMsg;
      got.push(m);
      if (m.type === "open") script((x) => ws.send(JSON.stringify(x)), got);
    });
  });
  const port = (wss.address() as { port: number }).port;
  return { url: `ws://localhost:${port}`, got, close: () => wss.close() };
}

const saved = (s: CommitmentSigner): SavedChannel => ({ channel, provider: "GTEST-" + Math.random(), commitmentPublicHex: s.publicHex, signed: "0", status: "open", openTx: "t", createdAt: Date.now() });

test("Pepe pays exactly for the tokens it received, with valid vouchers", async () => {
  const s = CommitmentSigner.random();
  const p = provider((send) => {
    send({ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "test", paid: "0" });
    send({ type: "tokens", text: "hello, world!! ", tokens: 3, owed: "3000" });
    send({ type: "tokens", text: "orbit", tokens: 1, owed: "4000" });
    send({ type: "done", outputTokens: 4, owed: "4000" });
  });
  const r = await pepeWith(s).ask(p.url, saved(s), "hi", 50);
  await new Promise((r) => setTimeout(r, 100));
  p.close();
  assert.equal(r.tokens, 4);
  assert.equal(r.paid, 4000n);
  const vouchers = p.got.filter((m) => m.type === "voucher");
  assert.equal(vouchers.length, 2);
  for (const v of vouchers) assert.ok(verifyVoucher({ channel, amount: BigInt(v.amount), sig: v.sig }, s.publicHex, Networks.TESTNET));
});

test("Pepe refuses to pay a provider that claims more than it delivered", async () => {
  const s = CommitmentSigner.random();
  const p = provider((send) => {
    send({ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "test", paid: "0" });
    send({ type: "tokens", text: "hi", tokens: 1, owed: "900000" });
  });
  await assert.rejects(pepeWith(s).ask(p.url, saved(s), "hi", 50), /refusing to pay/);
  await new Promise((r) => setTimeout(r, 100));
  p.close();
  assert.equal(p.got.filter((m) => m.type === "voucher").length, 0);
});

test("Pepe refuses a provider that raises its price, before paying for a single token", async () => {
  const s = CommitmentSigner.random();
  const p = provider((send) => {
    send({ type: "ready", pricePerToken: "2000", creditTokens: 32, model: "test", paid: "0" });
    for (let i = 1; i <= 5; i++) send({ type: "tokens", text: "abcde", tokens: 1, owed: String(i * 2000) });
  });
  await assert.rejects(pepeWith(s).ask(p.url, saved(s), "hi", 50), /asks 2000 per token, more than the 1000 Pepe accepts/);
  await new Promise((r) => setTimeout(r, 100));
  p.close();
  assert.equal(p.got.filter((m) => m.type === "voucher").length, 0);
  // An owner who agreed to a higher price can say so.
  const q = provider((send) => {
    send({ type: "ready", pricePerToken: "2000", creditTokens: 32, model: "test", paid: "0" });
    send({ type: "tokens", text: "abcde", tokens: 1, owed: "2000" });
    send({ type: "done", outputTokens: 1, owed: "2000" });
  });
  const r = await pepeWith(s, 2000n).ask(q.url, saved(s), "hi", 50);
  q.close();
  assert.equal(r.paid, 2000n);
});

test("Pepe stops at its per-request cap even if the provider keeps streaming", async () => {
  const s = CommitmentSigner.random();
  const p = provider((send) => {
    send({ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "test", paid: "0" });
    for (let i = 1; i <= 50; i++) send({ type: "tokens", text: "abcde", tokens: 1, owed: String(i * 1000) });
  });
  await assert.rejects(pepeWith(s).ask(p.url, saved(s), "hi", 10), /cap/);
  await new Promise((r) => setTimeout(r, 100)); // let in-flight vouchers reach the server
  p.close();
  const last = p.got.filter((m) => m.type === "voucher").pop();
  assert.ok(last && BigInt(last.amount) <= 20_000n, "never signs above 2x the price of maxTokens");
});

test("Pepe refuses a second 'ready' in the same answer: the price it accepted is the price it pays", async () => {
  const s = CommitmentSigner.random();
  const p = provider((send) => {
    send({ type: "ready", pricePerToken: "10", creditTokens: 32, model: "test", paid: "0" });
    send({ type: "tokens", text: "x".repeat(50), tokens: 10, owed: "100" });
    send({ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "test", paid: "0" });
    send({ type: "tokens", text: "abcde", tokens: 1, owed: "11000" });
    send({ type: "done", outputTokens: 11, owed: "11000" });
  });
  const c = saved(s);
  const pepe = pepeWith(s);
  await assert.rejects(pepe.ask(p.url, c, "hi", 100), /the provider sent a second ready/);
  await new Promise((r) => setTimeout(r, 100));
  p.close();
  assert.deepEqual(p.got.filter((m) => m.type === "voucher").map((v) => v.amount), ["100"], "10 tokens at 10, nothing at the new price");
  assert.equal(pepe.expectedPrice(c.provider), 10n, "the second price was not recorded");
});

test("Pepe refuses a price of 0, so a free 'ready' cannot open the way for a second one", async () => {
  const s = CommitmentSigner.random();
  const p = provider((send) => {
    send({ type: "ready", pricePerToken: "0", creditTokens: 32, model: "test", paid: "0" });
    send({ type: "tokens", text: "x".repeat(50), tokens: 10, owed: "0" });
    send({ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "test", paid: "0" });
    send({ type: "tokens", text: "abcde", tokens: 1, owed: "11000" });
  });
  await assert.rejects(pepeWith(s).ask(p.url, saved(s), "hi", 100), /invalid price/);
  await new Promise((r) => setTimeout(r, 100));
  p.close();
  assert.equal(p.got.filter((m) => m.type === "voucher").length, 0);
});

test("after a cancel, Pepe pays nothing at a price it refused", async () => {
  const s = CommitmentSigner.random();
  for (const prices of [["2000"], ["0", "1000"]]) {
    const cancel = new AbortController();
    const p = provider((send) => {
      cancel.abort(); // Pepe still reads what was on its way
      for (const pricePerToken of prices) send({ type: "ready", pricePerToken, creditTokens: 32, model: "test", paid: "0" });
      send({ type: "tokens", text: "abcde", tokens: 1, owed: "1000" });
    });
    await assert.rejects(pepeWith(s).ask(p.url, saved(s), "hi", 100, { signal: cancel.signal }), (e) => e instanceof CancelledError && e.partial.paid === 0n);
    await new Promise((r) => setTimeout(r, 100));
    p.close();
    assert.equal(p.got.filter((m) => m.type === "voucher").length, 0, prices.join());
  }
});

test("text Pepe refuses to pay for is never shown", async () => {
  const s = CommitmentSigner.random();
  for (const [text, owed, why] of [
    ["x".repeat(105), "0", /per-request cap/], // 21 tokens, one above twice the maximum
    ["hello", "900000", /refusing to pay/],
  ] as const) {
    const p = provider((send) => {
      send({ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "test", paid: "0" });
      send({ type: "tokens", text: "first", tokens: 1, owed: "1000" });
      send({ type: "tokens", text, tokens: 1, owed });
    });
    const shown: string[] = [];
    await assert.rejects(pepeWith(s).ask(p.url, saved(s), "hi", 10, { onText: (t) => shown.push(t) }), why);
    p.close();
    assert.deepEqual(shown, ["first"]);
  }
});

test("a message too large to be an honest answer is refused by its size, before Pepe reads it", async () => {
  const s = CommitmentSigner.random();
  const p = provider((send) => {
    send({ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "test", paid: "0" });
    send({ type: "tokens", text: "z".repeat(4 * 1024 * 1024), tokens: 1, owed: "0" });
  });
  let shown = 0;
  await assert.rejects(pepeWith(s).ask(p.url, saved(s), "hi", 10, { onText: (t) => (shown += t.length) }), /the provider sent a message above 66136 bytes/);
  await new Promise((r) => setTimeout(r, 100));
  p.close();
  assert.equal(shown, 0);
  assert.equal(p.got.filter((m) => m.type === "voucher").length, 0);
});

test("an honest answer always fits: the most Pepe pays for, in one message, with every character escaped", async () => {
  const s = CommitmentSigner.random();
  // 300 tokens asked, 600 delivered: exactly Pepe's per-request cap. JSON writes U+0001 as 6 bytes.
  const text = "\u0001".repeat(3_000);
  const p = provider((send) => {
    send({ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "m".repeat(500), paid: "0" });
    send({ type: "tokens", text, tokens: 600, owed: "600000" });
    send({ type: "done", outputTokens: 600, owed: "600000" });
  });
  const r = await pepeWith(s).ask(p.url, saved(s), "hi", 300);
  p.close();
  assert.equal(r.text, text);
  assert.equal(r.paid, 600_000n);
  assert.ok(JSON.stringify(text).length > 18_000);
  // `ws` keeps the limit in 32 bits, where a huge MAX_TOKENS would wrap around to "no limit".
  assert.equal(maxProviderMessageBytes(Number.MAX_SAFE_INTEGER), 100 * 1024 * 1024);
});

test("Pepe fails instead of waiting forever when the provider hangs up", async () => {
  const s = CommitmentSigner.random();
  const wss = new WebSocketServer({ port: 0 });
  wss.on("connection", (ws) => ws.on("message", () => ws.close()));
  const url = `ws://localhost:${(wss.address() as { port: number }).port}`;
  await assert.rejects(pepeWith(s).ask(url, saved(s), "hi", 10), /hung up/);
  wss.close();
});

test("Pepe survives a malformed message from the provider", async () => {
  const p = provider((send) => send({ type: "ready", pricePerToken: "abc", creditTokens: 32, model: "test", paid: "0" }));
  const s = CommitmentSigner.random();
  await assert.rejects(pepeWith(s).ask(p.url, saved(s), "hi", 10), /bad message/);
  p.close();
});

test("Pepe resends its best voucher, and refuses a provider that says it paid more", async () => {
  const s = CommitmentSigner.random();
  const p = provider((send) => send({ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "test", paid: "400000" }));
  await assert.rejects(pepeWith(s).ask(p.url, { ...saved(s), signed: "7000" }, "hi", 10), /Pepe signed 7000/);
  p.close();
  const first = p.got[0] as Extract<AgentMsg, { type: "open" }>;
  assert.ok(first.resume && verifyVoucher({ channel, amount: 7000n, sig: first.resume.sig }, s.publicHex, Networks.TESTNET));
});

test("a network error never makes Pepe abandon its channel and lock a second deposit", async () => {
  const s = CommitmentSigner.random();
  const { sb, actors, chain } = fakeChain({ pinned: s });
  sb.server.getContractData = async () => {
    throw new Error("fetch failed");
  };
  const pepe = new Pepe(actors(s));
  const c = { ...saved(s), channel: StrKey.encodeContract(Buffer.alloc(32, 9)), provider: chain.dep.provider };
  pepe.book.put(c);
  await assert.rejects(pepe.ensureChannel(5_000_000n, c.provider), /cannot read/);
  assert.equal(pepe.current(c.provider)?.channel, c.channel);
  assert.equal(chain.invokes.length, 0, "opened a second channel");
});

test("short pieces are not rounded up one by one", async () => {
  const s = CommitmentSigner.random();
  const pieces = ["A ", "way ", "to ", "pay ", "for ", "it ", "all ", "now"]; // 27 characters: 5 tokens, not 8
  const p = provider((send) => {
    send({ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "test", paid: "0" });
    let all = "";
    for (const x of pieces) {
      all += x;
      send({ type: "tokens", text: x, tokens: 1, owed: String(Math.max(1, Math.round(all.length / 5)) * 1000) });
    }
    send({ type: "done", outputTokens: 5, owed: "5000" });
  });
  const r = await pepeWith(s).ask(p.url, saved(s), "hi", 50);
  p.close();
  assert.equal(r.tokens, 5);
  assert.equal(r.paid, 5000n);
});
