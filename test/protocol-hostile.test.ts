/**
 * Hostile clients and hostile providers against the real other side, over real WebSockets on the fake chain:
 * replayed and foreign vouchers, parallel sessions, slow clients, and what each side can lose.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { WebSocketServer } from "ws";
import { CommitmentSigner } from "../src/lib/channel.ts";
import { LIST_PRICE } from "../src/lib/protocol.ts";
import { createProviderServer } from "../src/provider/listen.ts";
import { CREDIT_TOKENS, Provider } from "../src/provider/provider.ts";
import { client, closeAll, fakeProvider, sleep, voucher, words, world } from "./protocol-harness.ts";

after(closeAll);
const DEPOSIT = 5_000_000n;
const WINDOW = BigInt(CREDIT_TOKENS) * LIST_PRICE;

test("vouchers that must not count: another channel, another network, another key, replayed, lower, above what is owed, S out of range", async () => {
  const w = world();
  const srv = w.provider();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  pepe.book.patch(c.channel, { status: "closing" });
  const other = (await w.pepe().ensureChannel(DEPOSIT)).channel;
  const good = voucher(w.signer, c.channel, WINDOW);
  // S + L: the same signature to a check that does not require S < L.
  const L = 2n ** 252n + 27742317777372353535851937790883648493n;
  const sig = Buffer.from(good.sig, "hex");
  let S = sig.subarray(32).reduceRight((n, b) => (n << 8n) | BigInt(b), 0n) + L;
  for (let i = 32; i < 64; i++, S >>= 8n) sig[i] = Number(S & 0xffn);
  const cases: [string, { amount: string; sig: string }, RegExp][] = [
    ["another channel", { ...voucher(w.signer, other, WINDOW) }, /bad voucher signature/],
    ["mainnet", voucher(w.signer, c.channel, WINDOW, Networks.PUBLIC), /bad voucher signature/],
    ["another key", voucher(CommitmentSigner.random(), c.channel, WINDOW), /bad voucher signature/],
    ["signature of another amount", { amount: (WINDOW - 1n).toString(), sig: good.sig }, /bad voucher signature/],
    ["S + L", { amount: good.amount, sig: sig.toString("hex") }, /bad voucher signature/],
    ["above what is owed", voucher(w.signer, c.channel, WINDOW + 1n), /exceeds what is owed/],
    ["zero", voucher(w.signer, c.channel, 0n), /does not increase/],
  ];
  for (const [name, v, why] of cases) {
    const a = await client(srv.url);
    a.say({ type: "open", channel: c.channel, prompt: "x", maxTokens: 400 });
    await a.wait(() => a.tokens() === CREDIT_TOKENS || a.reason() !== undefined);
    assert.equal(a.reason(), undefined, name);
    a.say({ type: "voucher", ...v });
    await a.until("error");
    assert.match(a.reason()!, why, name);
    assert.equal(srv.p.bestVoucher(c.channel), undefined, name);
    await a.ended();
    await sleep(10);
    // Clear the debt this client left, so the next case starts the same way.
    (srv.p as unknown as { books: Map<string, { unpaid: bigint }> }).books.get(c.channel)!.unpaid = 0n;
  }
  // The good one counts once. Sent again it is refused, and the best voucher stays.
  const a = await client(srv.url);
  a.say({ type: "open", channel: c.channel, prompt: "x", maxTokens: CREDIT_TOKENS });
  await a.until("done");
  a.say({ type: "voucher", ...good });
  a.say({ type: "voucher", ...good });
  await a.until("error");
  assert.match(a.reason()!, /does not increase/);
  assert.equal(srv.p.bestVoucher(c.channel)?.amount, WINDOW);
  w.close();
});

test("a voucher for exactly the deposit is taken and paid in full; one base unit more is not, and nothing more is served", async () => {
  const w = world();
  const srv = w.provider();
  const c = await w.pepe().ensureChannel(10_500n); // ten tokens and a half
  const a = await client(srv.url, { signer: w.signer, channel: c.channel });
  a.say({ type: "open", channel: c.channel, prompt: "x", maxTokens: 400 });
  await a.until("done");
  assert.equal(a.tokens(), 10, "the half token is not served");
  await a.wait(() => srv.p.bestVoucher(c.channel)?.amount === 10_000n);
  a.ws.close();
  await a.ended();
  await sleep(10);
  const b = await client(srv.url);
  b.say({ type: "open", channel: c.channel, prompt: "x", maxTokens: 5, resume: voucher(w.signer, c.channel, 10_501n) });
  await b.until("error");
  assert.match(b.reason()!, /exceeds the channel deposit/);
  await b.ended();
  await sleep(10);
  const d = await client(srv.url);
  d.say({ type: "open", channel: c.channel, prompt: "x", maxTokens: 5, resume: voucher(w.signer, c.channel, 10_500n) });
  await d.until("error");
  assert.match(d.reason()!, /no balance left/);
  assert.equal(d.tokens(), 0);
  assert.equal(w.cash(srv.p.bestVoucher(c.channel)!), 10_500n);
  w.close();
});

test("twenty sessions at once on one channel: one is served, the credit window is not multiplied", async () => {
  const w = world();
  const srv = w.provider();
  const c = await w.pepe().ensureChannel(DEPOSIT);
  const all = await Promise.all(Array.from({ length: 20 }, () => client(srv.url)));
  for (const a of all) a.say({ type: "open", channel: c.channel, prompt: "x", maxTokens: 400 });
  await all[0]!.wait(() => all.reduce((n, a) => n + a.tokens(), 0) >= CREDIT_TOKENS);
  await sleep(50);
  assert.equal(all.reduce((n, a) => n + a.tokens(), 0), CREDIT_TOKENS);
  assert.equal(all.filter((a) => a.reason() === "channel already in use").length, 19);
  w.close();
});

test("two Pepes on one data directory ask at once: one answer is served, and both books agree with what was signed", async () => {
  const w = world({ llm: words(1, 1) });
  const srv = w.provider();
  const [one, two] = [w.pepe(), w.pepe()];
  const [c1, c2] = await Promise.all([one.ensureChannel(DEPOSIT), sleep(20).then(() => two.ensureChannel(DEPOSIT))]);
  assert.equal(c1.channel, c2.channel, "one channel for both");
  const r = await Promise.allSettled([one.ask(srv.url, c1, "a", 60), two.ask(srv.url, c2, "b", 60)]);
  assert.deepEqual(r.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
  assert.match(String((r.find((x) => x.status === "rejected") as PromiseRejectedResult).reason), /already in use/);
  await sleep(50);
  assert.equal(srv.p.bestVoucher(c1.channel)?.amount, 60_000n);
  assert.equal(one.book.get(c1.channel)?.signed, "60000");
  assert.equal(two.book.get(c1.channel)?.signed, "60000");
  w.close();
});

test("a provider that serves two Pepes on one channel at once gets no more than the text it sent to either", async () => {
  const w = world();
  const p = fakeProvider((send) => {
    send({ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "m", paid: "0" });
    for (let i = 1; i <= 20; i++) send({ type: "tokens", text: "abcde", tokens: 1, owed: String(i * 1_000) });
    send({ type: "done", outputTokens: 20, owed: "20000" });
  });
  const [one, two] = [w.pepe(), w.pepe()];
  const c = await one.ensureChannel(DEPOSIT);
  await Promise.all([one.ask(p.url, c, "a", 20), two.ask(p.url, c, "b", 20)]);
  await sleep(30);
  const best = p.vouchers().map((m) => Number((m as { amount: string }).amount)).sort((a, b) => a - b).at(-1);
  assert.equal(best, 20_000, "vouchers are cumulative: two answers side by side are worth one");
  assert.equal(one.book.get(c.channel)?.signed, "20000");
  w.close();
});

test("a provider cannot use a saved voucher to be paid twice, nor claim more than Pepe signed", async () => {
  const w = world();
  const srv = w.provider();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  await pepe.ask(srv.url, c, "x", 50);
  await sleep(30);
  const v = srv.p.bestVoucher(c.channel)!;
  assert.equal(w.cash(v), 50_000n);
  assert.equal(w.cash(v), 0n, "the same voucher again pays nothing");
  assert.throws(() => w.cash({ ...v, amount: v.amount + 1n }), /bad signature/);
  w.close();
});

test("a hostile provider that repeats, reorders or skips messages is paid once, for the text, or refused", async () => {
  const w = world();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  const ready = (paid: bigint) => ({ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "m", paid: String(paid) });
  const tok = (text: string, owed: bigint) => ({ type: "tokens", text, tokens: 1, owed: String(owed) });
  const done = { type: "done", outputTokens: 1, owed: "0" };
  const run = async (script: (start: bigint) => unknown[]) => {
    const start = BigInt(pepe.book.get(c.channel)!.signed);
    const p = fakeProvider((send) => script(start).forEach(send));
    const r = await pepe.ask(p.url, c, "x", 50, { idleMs: 300 }).then((x) => x.paid, (e: Error) => e.message);
    await sleep(10);
    p.close();
    return { r, up: BigInt(pepe.book.get(c.channel)!.signed) - start, vouchers: p.vouchers().length };
  };
  // The same amount claimed twice, with no new text: signed once.
  assert.deepEqual(await run((s) => [ready(s), tok("abcde", s + 1_000n), tok("", s + 1_000n), tok("", s), done]), { r: 1_000n, up: 1_000n, vouchers: 1 });
  // An old, lower claim after a higher one: Pepe counts the text, not the claim.
  assert.deepEqual(await run((s) => [ready(s), tok("abcde", s + 1_000n), tok("abcde", 0n), done]), { r: 2_000n, up: 2_000n, vouchers: 2 });
  // Text after "done" is not part of the answer: not shown, not signed, not in the book.
  assert.deepEqual(await run((s) => [ready(s), tok("abcde", s + 1_000n), done, ...Array.from({ length: 50 }, (_, i) => tok("abcde", s + BigInt(i + 2) * 1_000n))]), { r: 1_000n, up: 1_000n, vouchers: 1 });
  assert.deepEqual(await run(() => [done]), { r: "done before a price", up: 0n, vouchers: 0 });
  assert.deepEqual(await run((s) => [tok("abcde", s + 1_000n), ready(s), done]), { r: "tokens before a price", up: 0n, vouchers: 0 });
  assert.deepEqual(await run((s) => [ready(s), tok("", s + 1n), done]), { r: `provider claims ${4_001n} but only ${4_000n} was delivered; refusing to pay`, up: 0n, vouchers: 0 });
  // A provider that says nothing at all is dropped.
  assert.deepEqual(await run(() => []), { r: "the provider went silent", up: 0n, vouchers: 0 });
  w.close();
});

test("a small compressed message that unpacks to 40 MB is refused by its real size", async () => {
  const w = world();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1", perMessageDeflate: true });
  await new Promise((r) => wss.once("listening", r));
  wss.on("connection", (ws) => {
    ws.on("error", () => {});
    ws.on("message", () => ws.send(JSON.stringify({ type: "tokens", text: "z".repeat(40_000_000), tokens: 1, owed: "0" })));
  });
  try {
    await assert.rejects(pepe.ask(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, c, "x", 10), /a message above 66136 bytes/);
  } finally {
    for (const s of wss.clients) s.terminate();
    wss.close();
    w.close();
  }
});

test("slow clients: half a request, half a frame and a fragment with no end are all cut off, and an honest Pepe is served meanwhile", async () => {
  const w = world();
  const p = new Provider(w.dep, w.key, {}, words(), (c) => w.rpc.read(c), { recheckMs: 1 });
  const http = createProviderServer(p, { helloMs: 150, pingMs: 100 });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  const port = (http.address() as AddressInfo).port;
  const upgrade = `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${Buffer.alloc(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`;
  const raw = (first: string, then?: Buffer) => {
    const s = connect(port, "127.0.0.1", () => s.write(first));
    s.on("error", () => {});
    s.once("data", () => then && s.write(then));
    const gone = new Promise<void>((r) => s.once("close", () => r()));
    return { s, gone };
  };
  try {
    const slow = [
      raw(upgrade), // never says a word
      raw(upgrade, Buffer.from([0x81, 0xfe, 0xff])), // the first bytes of a masked text frame, and no more
      raw(upgrade, Buffer.from([0x01, 0x80, 0, 0, 0, 0])), // an empty fragment with no end
    ];
    const half = raw("GET / HTTP/1.1\r\nHost: x\r\nX-A: "); // not a WebSocket yet: it must not hold a slot
    const pepe = w.pepe();
    const c = await pepe.ensureChannel(DEPOSIT);
    assert.equal((await pepe.ask(`ws://127.0.0.1:${port}`, c, "x", 20)).tokens, 20);
    await Promise.all(slow.map((x) => x.gone));
    half.s.destroy();
  } finally {
    http.closeAllConnections();
    http.close();
    w.close();
  }
});

test("a channel that pays someone else, in another token, or with other code is refused before a token is sent", async () => {
  const w = world();
  const srv = w.provider();
  const c = await w.pepe().ensureChannel(DEPOSIT);
  const real = w.rpc.read;
  for (const [over, why] of [
    [{ to: Keypair.random().publicKey() }, /does not pay this provider/],
    [{ token: c.channel }, /not in USDC/],
    [{ wasmHash: "other" }, /not a known channel contract/],
    [{ wasmHash: undefined }, /not a known channel contract/],
    [{ closeEffectiveAt: 0 }, /closing/],
  ] as const) {
    w.rpc.read = async (id) => ({ ...(await real(id)), ...over });
    (srv.p as unknown as { refused: Map<string, unknown> }).refused.clear();
    const a = await client(srv.url);
    a.say({ type: "open", channel: c.channel, prompt: "x", maxTokens: 5 });
    await a.wait(() => a.got.length > 0);
    assert.match(a.reason() ?? "", why);
    assert.equal(a.tokens(), 0);
    a.ws.terminate();
    await sleep(5);
  }
  w.close();
});
