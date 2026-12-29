/**
 * One test for each problem our own attacks found in the payment protocol (docs/evidence/testing/protocol.md,
 * P1 to P18 and V1 to V3). Each of them failed on the code before its fix.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs, { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Address, Keypair, Networks, StrKey, scValToNative, type xdr } from "@stellar/stellar-sdk";
import type { WebSocket } from "ws";
import { runAgent } from "../src/agent/agent-run.ts";
import { ChannelBook, type SavedChannel } from "../src/agent/book.ts";
import { PENDING_MS } from "../src/agent/pepe.ts";
import { CommitmentSigner, verifyProof, verifyVoucher } from "../src/lib/channel.ts";
import { updateJson, writeJson } from "../src/lib/json-file.ts";
import type { Llm } from "../src/lib/llm.ts";
import { LIST_PRICE, parseAgentMsg, parseProviderMsg } from "../src/lib/protocol.ts";
import { RPC_TIMEOUT_MS, Soroban, SorobanError } from "../src/lib/soroban.ts";
import { CREDIT_TOKENS } from "../src/provider/provider.ts";
import { fakeRpc } from "./fake-rpc.ts";
import { client, closeAll, fakeProvider, sleep, tempDir, voucher, words, world } from "./protocol-harness.ts";

const DEPOSIT = 5_000_000n;
const WINDOW = BigInt(CREDIT_TOKENS) * LIST_PRICE;
const root = process.getuid?.() === 0;
const now = Date.now;
after(() => {
  Date.now = now;
  closeAll();
});
const ready = (paid: bigint, more: object = {}) => ({ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "m", paid: String(paid), ...more });
const tok = (text: string, owed: bigint) => ({ type: "tokens", text, tokens: 1, owed: String(owed) });
const done = { type: "done", outputTokens: 1, owed: "0" };
const openOn = (channel: string, more: object = {}) => ({ type: "open", channel, prompt: "x", maxTokens: 400, ...more });

test("P1: a stranger who knows the channel, its best voucher and an old proof gets no token, does not hold the channel and leaves no debt", async () => {
  const w = world({ options: { voucherMs: 300 } });
  const srv = w.provider();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  await pepe.ask(srv.url, c, "x", 5);
  const best = srv.p.bestVoucher(c.channel)!;
  // Everything a listener on the wire, or a reader of the chain, could have saved.
  const nonce = "ab".repeat(32);
  const oldProof = w.signer.prove(c.channel, nonce, Networks.TESTNET);
  const answers: [string, (channel: string, nonce: string) => string | undefined][] = [
    ["says nothing", () => undefined],
    ["an old proof", () => oldProof],
    ["the best voucher's signature", () => best.sig],
    ["its own key", (ch, n) => CommitmentSigner.random().prove(ch, n, Networks.TESTNET)],
    ["a proof for another channel", (_ch, n) => w.signer.prove(w.dep.factory, n, Networks.TESTNET)],
    ["a proof for mainnet", (ch, n) => w.signer.prove(ch, n, Networks.PUBLIC)],
  ];
  const strangers = await Promise.all(answers.map(([, prove]) => client(srv.url, undefined, prove)));
  for (const s of strangers) s.say(openOn(c.channel, { resume: { amount: best.amount.toString(), sig: best.sig } }));
  // While the silent one is still connected, Pepe is served.
  await sleep(30);
  assert.equal(strangers[0]!.ws.readyState, strangers[0]!.ws.OPEN);
  assert.equal((await pepe.ask(srv.url, pepe.current()!, "x", 40)).tokens, 40);
  for (const [i, s] of strangers.entries()) {
    await s.until("error");
    assert.match(s.reason()!, /did not prove it holds the channel's voucher key/, answers[i]![0]);
    assert.equal(s.got.length, 1, `${answers[i]![0]}: not even a price`);
  }
  // And after they are gone, there is no debt.
  assert.equal((await pepe.ask(srv.url, pepe.current()!, "x", 40)).settled, undefined);
  w.close();
});

test("P1: a proof is not a voucher, a voucher is not a proof, and a proof out of turn ends the connection", async () => {
  const w = world();
  const s = w.signer;
  const nonce = "0".repeat(64);
  const sig = s.prove(w.dep.usdc, nonce, Networks.TESTNET);
  assert.equal(verifyProof(w.dep.usdc, nonce, sig, s.publicHex, Networks.TESTNET), true);
  assert.equal(verifyProof(w.dep.usdc, "1".repeat(64), sig, s.publicHex, Networks.TESTNET), false);
  for (const amount of [0n, 1n, 10n ** 38n]) {
    assert.equal(verifyVoucher({ channel: w.dep.usdc, amount, sig }, s.publicHex, Networks.TESTNET), false);
    assert.equal(verifyProof(w.dep.usdc, nonce, s.sign(w.dep.usdc, amount, Networks.TESTNET).sig, s.publicHex, Networks.TESTNET), false);
  }
  for (const bad of [{ type: "proof" }, { type: "proof", sig: "00" }, { type: "proof", sig: 5 }]) assert.equal(parseAgentMsg(JSON.stringify(bad)), undefined);
  for (const bad of ["", "00", "A".repeat(64), `${nonce}00`, 5]) assert.equal(parseProviderMsg(JSON.stringify({ type: "challenge", nonce: bad })), undefined);

  const srv = w.provider();
  const early = await client(srv.url);
  early.say({ type: "proof", sig });
  await early.until("error");
  const c = await w.pepe().ensureChannel(DEPOSIT);
  const twice = await client(srv.url);
  twice.say(openOn(c.channel));
  await twice.until("ready");
  twice.say({ type: "proof", sig });
  await twice.wait(() => twice.reason() !== undefined);
  // A provider that keeps asking for signatures is dropped by Pepe.
  const p = fakeProvider((send) => {
    send({ type: "challenge", nonce });
    send({ type: "challenge", nonce });
  });
  await assert.rejects(w.pepe().ask(p.url, c, "x", 5), /challenge out of turn/);
  p.close();
  w.close();
});

/** A socket in memory: what it says and when it closes happen at once, so the order is exact. */
class MemorySocket extends EventEmitter {
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readyState = 1;
  readonly got: { type: string; nonce: string }[] = [];
  send(data: string): void {
    this.got.push(JSON.parse(data) as { type: string; nonce: string });
  }
  say(m: unknown): void {
    this.emit("message", Buffer.from(typeof m === "string" ? m : JSON.stringify(m)));
  }
  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }
  terminate(): void {
    this.close();
  }
}

test("P1: a client that proves its key and hangs up at the same moment does not leave the channel locked", async () => {
  const w = world();
  const srv = w.provider();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  const ws = new MemorySocket();
  srv.p.handle(ws as unknown as WebSocket);
  ws.say(openOn(c.channel));
  await sleep(10);
  assert.equal(ws.got[0]?.type, "challenge");
  ws.say({ type: "proof", sig: w.signer.prove(c.channel, ws.got[0]!.nonce, Networks.TESTNET) });
  ws.close();
  await sleep(10);
  assert.equal((await pepe.ask(srv.url, c, "x", 5)).tokens, 5);
  w.close();
});

/** Pepe's own commands on a chain whose RPC does not know the channels in `hidden`. */
function lagging(w: ReturnType<typeof world>) {
  const real = w.sb.server.getContractData;
  const o = { hidden: false };
  w.sb.server.getContractData = async (id: string) => {
    if (o.hidden) throw Object.assign(new Error("not found"), { code: 404 });
    return real(id);
  };
  return o;
}

test("P2: an open whose fate is unknown stays in the book when the RPC answers 'not found', and no second deposit is made", async () => {
  const w = world();
  const rpc = lagging(w);
  w.chain.after = (i) => {
    if (i.method !== "open") return;
    rpc.hidden = true;
    throw new SorobanError("tx ab: the RPC stopped answering, so it is unknown whether it was included", "ab");
  };
  const pepe = w.pepe();
  await assert.rejects(pepe.ensureChannel(DEPOSIT), /unknown whether/);
  assert.equal(pepe.channels()[0]?.status, "pending");
  await assert.rejects(pepe.ensureChannel(DEPOSIT), /may still land/);
  rpc.hidden = false;
  assert.equal((await pepe.ensureChannel(DEPOSIT)).status, "open");
  assert.equal(w.chain.channels.size, 1);
  // Refused for sure: nothing to wait for.
  assert.equal(new SorobanError("refused in simulation").didNothing, true);
  assert.equal(new SorobanError("tx ab failed: txFailed", "ab", [], [], "txFailed").didNothing, true);
  assert.equal(new SorobanError("send failed: txBadSeq", undefined, [], [], "txBadSeq", false).didNothing, false);
  w.close();
});

test("P2: only the chain's clock closes a pending open, and a channel that turns up later is open again", async () => {
  const w = world();
  const rpc = lagging(w);
  const ledger = w.sb.server.getLatestLedger;
  let chainTime = now();
  w.sb.server.getLatestLedger = (async () => ({ ...(await ledger()), closeTime: String(Math.floor(chainTime / 1000)) })) as typeof ledger;
  const pepe = w.pepe();
  const other = w.pepe();
  const invoke = w.sb.invoke;
  const during: string[] = [];
  w.sb.invoke = (async (...a: Parameters<typeof invoke>) => {
    if (a[1] === "open") {
      // Another process, its clock ahead, looks while the open is on its way.
      Date.now = () => now() + PENDING_MS + 1;
      await other.reconcile();
      during.push(other.channels()[0]!.status);
      Date.now = now;
      // The same, with a chain that really is past the time: closed, but not for good.
      chainTime += PENDING_MS + 10_000;
      await other.reconcile();
      during.push(other.channels()[0]!.status);
    }
    return invoke(...a);
  }) as typeof invoke;
  assert.equal((await pepe.ensureChannel(DEPOSIT)).status, "open");
  assert.deepEqual(during, ["pending", "closed"]);

  // Written off, then found: by the next request, and by reclaim even in a book from before this rule.
  const [c] = pepe.channels();
  const file = join(w.dir, "pepe-channels.json");
  const book = JSON.parse(readFileSync(file, "utf8")) as { channels: Record<string, SavedChannel> };
  const lost = { ...book.channels[c!.channel]!, status: "closed" as const, openTx: undefined };
  writeJson(file, { version: 2, channels: { [c!.channel]: { ...lost, unproven: true } } });
  assert.equal((await pepe.ensureChannel(DEPOSIT)).channel, c!.channel);
  writeJson(file, { version: 2, channels: { [c!.channel]: { ...lost, createdAt: 5 } } });
  assert.equal(pepe.current(), undefined);
  assert.equal((await pepe.reclaim(() => {}, undefined, 1)).channel, c!.channel);
  assert.equal(w.chain.channels.get(c!.channel)!.refunded, true);
  assert.equal(w.chain.channels.size, 1, "one deposit in all");
  rpc.hidden = true;
  await assert.rejects(pepe.reclaim(() => {}, undefined, 1), /no channel with this provider/);
  w.close();
});

test("P2: one wrong 'balance 0' does not make Pepe forget a deposit", async () => {
  const w = world();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  const read = w.sb.read;
  w.sb.read = async (id, method, ...a) => (id === c.channel && method === "balance" ? 0n : read(id, method, ...a));
  await assert.rejects(pepe.reclaim(() => {}, undefined, 1), /says it is empty, but not that it was closed/);
  await pepe.ensureChannel(DEPOSIT);
  assert.equal(pepe.book.get(c.channel)?.status, "closing");
  w.sb.read = read;
  await pepe.reclaim(() => {}, undefined, 1);
  assert.equal(w.chain.channels.get(c.channel)!.refunded, true);
  w.close();
});

test("P3: text sent after 'done' is not shown, not paid and not in the next request", async () => {
  const w = world();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  const resumed: string[] = [];
  const p = fakeProvider((send, open) => {
    const s = BigInt(open.resume?.amount ?? 0);
    resumed.push(open.resume?.amount ?? "0");
    for (const m of [ready(s), tok("abcde", s + 1_000n), done]) send(m);
    for (let i = 2n; i < 100n; i++) send(tok("abcde", s + i * 1_000n));
  });
  let shown = "";
  for (let i = 0; i < 3; i++) assert.equal((await pepe.ask(p.url, pepe.current() ?? c, "x", 50, { onText: (t) => { shown += t; } })).paid, 1_000n);
  await sleep(20);
  assert.equal(shown, "abcde".repeat(3));
  assert.deepEqual(resumed, ["0", "1000", "2000"]);
  assert.equal(pepe.book.get(c.channel)?.signed, "3000");
  p.close();
  w.close();
});

test("P4: what a crash left unpaid, even a full window, is settled by the next request", async () => {
  const w = world();
  const srv = w.provider();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  // As if Pepe died: tokens arrive and nothing is signed for them.
  const dead = await client(srv.url);
  dead.say(openOn(c.channel));
  await dead.wait(() => dead.tokens() === CREDIT_TOKENS);
  dead.ws.terminate();
  await sleep(20);
  const r = await pepe.ask(srv.url, c, "x", 10);
  assert.equal(r.tokens, 10);
  assert.equal(r.paid, 10_000n);
  assert.equal(r.settled, WINDOW, "the user is told");
  assert.equal(srv.p.bestVoucher(c.channel)?.amount, WINDOW + 10_000n);
  assert.equal(pepe.book.get(c.channel)?.carried, String(WINDOW));
  w.close();
});

test("P4: a debt below the window is settled first, so a first batch that does not fit beside it cannot block the channel", async () => {
  const w = world({ llm: words(20), options: { voucherMs: 400 } });
  const srv = w.provider();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  const dead = await client(srv.url);
  dead.say(openOn(c.channel));
  await dead.wait(() => dead.tokens() === 20);
  dead.ws.terminate();
  await sleep(20);
  const r = await pepe.ask(srv.url, c, "x", 40);
  assert.equal(r.settled, 20_000n);
  assert.equal(r.tokens, 40);
  w.close();
});

test("a provider cashes the higher voucher that another process on the same folder saved", async () => {
  for (const how of ["watch", "close"] as const) {
    const w = world();
    const a = w.provider();
    const pepe = w.pepe();
    const c = await pepe.ensureChannel(DEPOSIT);
    await pepe.ask(a.url, c, "x", 10);
    await pepe.ask(w.provider().url, pepe.current()!, "x", 100);
    assert.equal(a.p.bestVoucher(c.channel)?.amount, 10_000n, "a has not looked yet");
    const cashed: unknown[] = [];
    (a.p as unknown as { sb: { invoke: unknown } }).sb.invoke = async (_ch: string, _m: string, args: xdr.ScVal[]) => {
      cashed.push(scValToNative(args[0]!));
      return { hash: "x", ledger: 1, returnValue: undefined };
    };
    if (how === "watch") {
      w.chain.channels.get(c.channel)!.closeAt = 999_999;
      await a.p.check();
    } else await a.p.close(c.channel);
    assert.deepEqual(cashed, [110_000n], how);
    w.close();
  }
});

test("P4: a provider that invents old debts gets one window per channel, then Pepe leaves the channel", async () => {
  const w = world();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  const p = fakeProvider((send, open) => {
    const s = BigInt(open.resume?.amount ?? 0);
    for (const m of [ready(s, { unpaid: "20000" }), tok("abcde", s + 21_000n), done]) send(m);
  });
  assert.equal((await pepe.ask(p.url, c, "x", 5)).settled, 20_000n);
  await assert.rejects(pepe.ask(p.url, pepe.current()!, "x", 5), /more than Pepe accepts on one channel/);
  assert.equal(pepe.book.get(c.channel)?.signed, "21000", "nothing more is signed");
  assert.equal(pepe.current(), undefined);
  assert.notEqual((await pepe.ensureChannel(DEPOSIT)).channel, c.channel);
  p.close();
  w.close();
});

test("P5: a disk that refuses a write ends that answer, not the provider, and the voucher still counts", { skip: root }, async () => {
  const w = world();
  const dir = tempDir();
  const srv = w.provider({ dir });
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  chmodSync(dir, 0o500);
  try {
    await assert.rejects(pepe.ask(srv.url, c, "x", 10), (e: Error) => /could not save the voucher|cannot save vouchers/.test(e.message) && !e.message.includes(dir));
    assert.ok(srv.p.bestVoucher(c.channel), "kept in memory");
    await assert.rejects(pepe.ask(srv.url, pepe.current()!, "x", 10), /cannot save vouchers right now/);
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal((await pepe.ask(srv.url, pepe.current()!, "x", 10)).tokens, 10);
  const saved = JSON.parse(readFileSync(join(dir, "provider-vouchers.json"), "utf8")) as Record<string, { amount: string }>;
  assert.equal(saved[c.channel]?.amount, pepe.book.get(c.channel)?.signed);
  w.close();
});

/** Channels that owe `amounts`, all being closed. Returns the order the watcher cashes them in. */
async function cashAll(channels: { amount: bigint; closeAt: number }[], ledger: number, balance = DEPOSIT) {
  const cashed: string[] = [];
  const f = fakeRpc({ ledger });
  const w = world({ events: { onCashed: (ch) => void cashed.push(ch) }, options: { soroban: { server: f.server, pollMs: 1 } } });
  const ids = channels.map((_, i) => StrKey.encodeContract(Buffer.alloc(32, 50 + i)));
  writeFileSync(join(w.dir, "provider-vouchers.json"), JSON.stringify(Object.fromEntries(ids.map((id, i) => [id, voucher(w.signer, id, channels[i]!.amount)]))));
  let reads = 0;
  let most = 0;
  w.rpc.read = async (id) => {
    most = Math.max(most, ++reads);
    await sleep(5);
    reads--;
    const c = channels[ids.indexOf(id)]!;
    return { channel: id, token: w.dep.usdc, from: "C", to: w.key.publicKey(), commitmentKey: w.signer.publicHex, refundWaitingPeriod: 12, wasmHash: "code", deposited: DEPOSIT, withdrawn: 0n, balance, closeEffectiveAt: c.closeAt };
  };
  await w.provider().p.check();
  w.close();
  return { order: cashed.map((id) => ids.indexOf(id)), most, sent: f.sent.length };
}

test("P6: closes that come together are cashed in the order that loses least, and read side by side", async () => {
  const r = await cashAll([{ amount: 10_000n, closeAt: 200 }, { amount: 900_000n, closeAt: 90 }, { amount: 300_000n, closeAt: 200 }, { amount: 200_000n, closeAt: 200 }], 100);
  assert.deepEqual(r.order, [2, 3, 0, 1], "inside the wait first, largest first; then the late one");
  assert.ok(r.most > 1, "one slow read does not hold the others");
});

test("P6: a big close that starts while small ones are cashed goes next", async () => {
  const f = fakeRpc({ ledger: 100 });
  const cashed: string[] = [];
  const w = world({ events: { onCashed: (ch) => void cashed.push(ch) }, options: { soroban: { server: f.server, pollMs: 1 } } });
  const ids = [0, 1, 2, 3].map((i) => StrKey.encodeContract(Buffer.alloc(32, 60 + i)));
  const big = ids[3]!;
  writeFileSync(join(w.dir, "provider-vouchers.json"), JSON.stringify(Object.fromEntries(ids.map((id) => [id, voucher(w.signer, id, id === big ? 900_000n : 1_000n)]))));
  w.rpc.read = async (id) => ({
    channel: id, token: w.dep.usdc, from: "C", to: w.key.publicKey(), commitmentKey: w.signer.publicHex, refundWaitingPeriod: 12, wasmHash: "code", deposited: DEPOSIT, withdrawn: 0n, balance: DEPOSIT,
    // The payer closes the big one only after the first small one was cashed.
    closeEffectiveAt: id === big && cashed.length === 0 ? undefined : 110,
  });
  await w.provider().p.check();
  assert.equal(cashed.indexOf(big), 1);
  assert.equal(cashed.length, 4, "each once");
  w.close();
});

test("V2: after the refund wait the voucher is still cashed, until the channel is empty", async () => {
  assert.equal((await cashAll([{ amount: 200_000n, closeAt: 90 }], 100)).sent, 1);
  assert.equal((await cashAll([{ amount: 200_000n, closeAt: 90 }], 100, 0n)).sent, 0);
});

test("P7 and V1: every RPC client has a time limit, unless one is given", () => {
  const timeout = (o?: { rpcTimeoutMs: number }) => (new Soroban({ rpcUrl: "https://rpc.invalid", networkPassphrase: "x" } as never, Keypair.random(), false, o).server as unknown as { httpClient: { defaults: { timeout?: number } } }).httpClient.defaults.timeout;
  assert.equal(timeout(), RPC_TIMEOUT_MS);
  assert.ok(RPC_TIMEOUT_MS > 0 && RPC_TIMEOUT_MS <= 15_000, "several tries fit in a refund wait of about 60 s");
  assert.equal(timeout({ rpcTimeoutMs: 100 }), 100);
});

test("P8: two provider processes on one data directory keep each other's vouchers, and the higher one of a shared channel", async () => {
  const w = world();
  const [a, b] = [w.provider(), w.provider()];
  const pepe = w.pepe();
  const pay = async (url: string, n: number) => {
    const c = await pepe.ensureChannel(DEPOSIT);
    await pepe.ask(url, c, "x", n);
    return c.channel;
  };
  const one = await pay(a.url, 5);
  pepe.book.patch(one, { status: "closing" });
  const two = await pay(b.url, 7);
  await pay(a.url, 3);
  // Process b still has 7 for the shared channel in memory, and saves again for another reason.
  (b.p as unknown as { save(c: string): boolean }).save(two);
  const next = w.provider();
  assert.equal(next.p.bestVoucher(one)?.amount, 5_000n);
  assert.equal(next.p.bestVoucher(two)?.amount, 10_000n);
  w.close();
});

test("P9: a debt and a big batch together never pass the credit window", async () => {
  for (const batch of [31, 20, 3]) {
    const w = world({ llm: words(batch), options: { voucherMs: 60 } });
    const srv = w.provider();
    const c = await w.pepe().ensureChannel(DEPOSIT);
    let got = 0;
    for (let i = 0; i < 3; i++) {
      const a = await client(srv.url);
      a.say(openOn(c.channel));
      await a.until("error");
      got += a.tokens();
      await a.ended();
      await sleep(10);
    }
    assert.ok(got > 0 && got <= CREDIT_TOKENS, `batches of ${batch}: ${got} unpaid`);
    w.close();
  }
});

test("P10: a provider that lost its vouchers starts from what was already withdrawn", async () => {
  const w = world({ options: { voucherMs: 60 } });
  let srv = w.provider();
  const c = await w.pepe().ensureChannel(250_000n);
  const pay = async () => {
    const a = await client(srv.url, { signer: w.signer, channel: c.channel });
    a.say(openOn(c.channel, { maxTokens: 200 }));
    await a.wait(() => a.got.some((m) => m.type === "done" || m.type === "error"));
    a.ws.close();
    await a.ended();
    await sleep(10);
    return a.tokens();
  };
  assert.equal(await pay(), 200);
  assert.equal(w.cash(srv.p.bestVoucher(c.channel)!), 200_000n);
  srv.kill();
  rmSync(join(w.dir, "provider-vouchers.json"));
  srv = w.provider();
  assert.equal(await pay(), 50, "only what the channel can still pay");
  assert.equal(w.cash(srv.p.bestVoucher(c.channel)!), 50_000n);
  w.close();
});

test("P11: Pepe never signs above the deposit, and does not top up a channel that is signed away", async () => {
  const w = world();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(10_000n);
  const p = fakeProvider((send) => {
    send(ready(0n));
    for (let i = 1n; i <= 60n; i++) send(tok("abcde", i * 1_000n));
    send(done);
  });
  await assert.rejects(pepe.ask(p.url, c, "x", 50), /deposit does not cover more text/);
  assert.equal(pepe.book.get(c.channel)?.signed, "10000");
  // A book from before this rule may say more was signed.
  pepe.book.raiseSigned(c.channel, 60_000n);
  const next = await pepe.ensureChannel(10_000n, undefined, () => {}, 5_000n);
  assert.notEqual(next.channel, c.channel);
  assert.equal(w.chain.invokes.filter((i) => i.method === "top_up").length, 0);
  // After a top-up the new deposit is the limit.
  pepe.book.raiseSigned(next.channel, 9_000n);
  assert.equal((await pepe.ensureChannel(10_000n, undefined, () => {}, 5_000n)).deposited, "20000");
  p.close();
  w.close();
});

test("P12: empty messages do not keep Pepe waiting, and no answer lasts for ever", async () => {
  const w = world();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  const drip = (text: string) =>
    fakeProvider((send, open, ws) => {
      const s = BigInt(open.resume?.amount ?? 0);
      send(ready(s));
      const t = setInterval(() => send(tok(text, 0n)), 20);
      ws.on("close", () => clearInterval(t));
    });
  const silent = drip("");
  const slow = drip("a");
  const t0 = performance.now();
  await assert.rejects(pepe.ask(silent.url, c, "x", 50, { idleMs: 200 }), /went silent/);
  await assert.rejects(pepe.ask(slow.url, c, "x", 5_000, { idleMs: 200, totalMs: 500 }), /took too long/);
  assert.ok(performance.now() - t0 < 2_500);
  silent.close();
  slow.close();
  w.close();
});

test("P13: vouchers of one base unit do not stretch the time to pay for a batch", async () => {
  const w = world({ options: { voucherMs: 200 } });
  const srv = w.provider();
  const c = await w.pepe().ensureChannel(DEPOSIT);
  const a = await client(srv.url);
  a.say(openOn(c.channel));
  await a.wait(() => a.tokens() === CREDIT_TOKENS);
  let n = 0n;
  const t = setInterval(() => a.say({ type: "voucher", ...voucher(w.signer, c.channel, ++n) }), 50);
  try {
    await a.wait(() => a.reason() !== undefined, 1_500);
    assert.match(a.reason()!, /no voucher within/);
    assert.ok(n > 1n);
  } finally {
    clearInterval(t);
    w.close();
  }
});

test("P14: a disk that fills up while a lock is written leaves no lock, and an empty lock blocks for a second at most", () => {
  const file = join(tempDir(), "state.json");
  const real = fs.writeSync;
  (fs as { writeSync: unknown }).writeSync = () => {
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => writeJson(file, 1), /ENOSPC/);
  } finally {
    (fs as { writeSync: unknown }).writeSync = real;
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(`${file}.lock`), false);
  writeFileSync(`${file}.lock`, "");
  const t0 = performance.now();
  updateJson(file, () => 2);
  assert.ok(performance.now() - t0 < 3_000);
});

test("P15: two Pepes that start together, one with a slow RPC, end with one deposit and one top-up", async () => {
  const w = world();
  const [a, b] = [w.pepe(), w.pepe()];
  const read = w.sb.read;
  let gate: Promise<void> | undefined;
  w.sb.read = async (id, method, ...x) => {
    const wait = gate;
    const r = await read(id, method, ...x);
    if (method === "params") await wait;
    return r;
  };
  /** Runs `job` on b with its RPC held until a is done with the same job. */
  const race = async (job: (p: typeof a) => Promise<SavedChannel>) => {
    let go!: () => void;
    gate = new Promise((r) => (go = r));
    const slow = job(b);
    await sleep(10);
    gate = undefined;
    const fast = await job(a);
    go();
    return [fast, await slow];
  };
  const [x, y] = await race((p) => p.ensureChannel(1_000_000n));
  assert.equal(x!.channel, y!.channel);
  assert.equal(w.chain.channels.size, 1);
  a.book.raiseSigned(x!.channel, 990_000n);
  await race((p) => p.ensureChannel(1_000_000n, undefined, () => {}, 100_000n));
  assert.equal(w.chain.invokes.filter((i) => i.method === "top_up").length, 1);
  w.close();
});

test("P16: a client is told that something failed, never the error's own text", async () => {
  const seen: string[] = [];
  const broken: Llm = { name: "m", stream: async () => Promise.reject(new Error("POST http://10.0.0.5/v1 key sk-123 failed")) };
  const w = world({ llm: broken, events: { onReject: (_c, why) => void seen.push(why) } });
  const srv = w.provider();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  await assert.rejects(pepe.ask(srv.url, c, "x", 5), (e: Error) => e.message === "provider: generation failed");
  w.rpc.read = async () => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.9"));
  await assert.rejects(pepe.ask(srv.url, c, "x", 5), (e: Error) => e.message === "provider: channel rejected: could not read the channel on-chain");
  assert.match(seen.join("\n"), /sk-123[\s\S]*10\.0\.0\.9/, "the operator still sees it");
  w.close();
});

test("P17: what a provider sends cannot drive the terminal", async () => {
  const evil = "\u001b]0;pwned\u0007\u001b[2J\u001b[1;1Hok\r\u009b31m\u202e";
  const w = world();
  const pepe = w.pepe();
  const p = fakeProvider((send) => [ready(0n, { model: `m${evil}` }), tok(`line\n\tía💸${evil}`, 0n), done].forEach(send));
  const out: string[] = [];
  await runAgent({ url: p.url, prompt: "x", maxTokens: 50, deposit: DEPOSIT, pepe: () => pepe, check: async () => {}, log: (s) => out.push(s), write: (s) => out.push(s) });
  const text = out.join("");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: they are what must be gone
  assert.doesNotMatch(text, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e]/);
  assert.match(text, /line\n\tía💸/, "new lines, tabs and other scripts stay");
  const e = parseProviderMsg(JSON.stringify({ type: "error", reason: evil }));
  assert.equal(e?.type === "error" && e.reason, "]0;pwned[2J[1;1Hok31m");
  p.close();
  w.close();
});

test("P18a and P18d: a refused socket starts nothing, and a client gone while the model is looked up leaves no answer behind", async () => {
  let runs = 0;
  let slow = false;
  const llm: Llm = {
    name: "m",
    refresh: async () => void (slow && (await sleep(400))),
    stream: async () => {
      runs++;
      return { outputTokens: 0, model: "m" };
    },
  };
  const w = world({ llm });
  const srv = w.provider();
  const c = await w.pepe().ensureChannel(DEPOSIT);
  const real = w.rpc.read;
  let reads = 0;
  w.rpc.read = async (id) => {
    reads++;
    return real(id);
  };
  const a = new MemorySocket();
  srv.p.handle(a as unknown as WebSocket);
  a.say("garbage");
  a.say(openOn(c.channel));
  await sleep(10);
  assert.equal(reads, 0, "not even a look at the channel");
  slow = true;
  const b = await client(srv.url);
  b.say(openOn(c.channel));
  await sleep(30);
  b.ws.terminate();
  await sleep(500);
  assert.equal(runs, 0);
  w.close();
});

test("P18b: a full window that waits for its voucher is on disk, so a provider killed then still knows it", async () => {
  const w = world();
  const srv = w.provider();
  const c = await w.pepe().ensureChannel(DEPOSIT);
  const a = await client(srv.url);
  a.say(openOn(c.channel));
  await a.wait(() => a.tokens() === CREDIT_TOKENS);
  await sleep(20);
  const saved = JSON.parse(readFileSync(join(w.dir, "provider-vouchers.json"), "utf8")) as Record<string, { unpaid: string }>;
  assert.equal(saved[c.channel]?.unpaid, String(WINDOW));
  w.close();
});

test("P18c: one wrong 'balance 0' does not blind the watcher", async () => {
  const f = fakeRpc({ ledger: 100 });
  const w = world({ options: { soroban: { server: f.server, pollMs: 1 } } });
  const srv = w.provider();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  await pepe.ask(srv.url, c, "x", 10);
  const real = w.rpc.read;
  w.rpc.read = async (id) => ({ ...(await real(id)), balance: 0n });
  await srv.p.check();
  w.rpc.read = real;
  w.chain.channels.get(c.channel)!.closeAt = 110;
  await srv.p.check();
  assert.equal(f.sent.length, 1, "cashed");
  assert.equal(Address.fromScAddress((f.sent[0]!.operations[0] as unknown as { func: { invokeContract: { contractAddress: never } } }).func.invokeContract.contractAddress).toString(), c.channel);
  w.close();
});

test("P18e and P18f: a record from a clock a year ahead blocks nothing for long, and a book Pepe cannot read is never overwritten", async () => {
  const w = world();
  w.chain.before = (i) => {
    if (i.method === "open") throw new Error("socket hang up");
  };
  const pepe = w.pepe();
  Date.now = () => now() + 365 * 86_400_000;
  await assert.rejects(pepe.ensureChannel(DEPOSIT), /socket hang up/);
  Date.now = now;
  w.chain.before = () => {};
  assert.equal((await pepe.ensureChannel(DEPOSIT)).status, "open");

  const file = join(tempDir(), "book.json");
  const rec = { channel: "C", provider: "G", commitmentPublicHex: "", signed: "5", status: "open", createdAt: 1 };
  for (const bad of [{ version: 3, channels: { C: rec } }, { version: 2, channels: { C: { ...rec, provider: undefined } } }]) {
    writeFileSync(file, JSON.stringify(bad));
    assert.throws(() => new ChannelBook(file).raiseSigned("C", 9n), /version 3|no provider/);
    assert.equal(readFileSync(file, "utf8"), JSON.stringify(bad));
  }
  w.close();
});

test("P18g: answers asked one right after the other are all served", async () => {
  const w = world();
  const srv = w.provider();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  for (let i = 0; i < 40; i++) assert.equal((await pepe.ask(srv.url, pepe.current() ?? c, "x", 3)).tokens, 3);
  w.close();
});

test("V3: a client that vanishes after 'done' gives the channel back in about a second", async () => {
  const w = world({ options: { afterDoneMs: 50 } });
  const srv = w.provider();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  const a = await client(srv.url, { signer: w.signer, channel: c.channel });
  a.say(openOn(c.channel, { maxTokens: 5 }));
  await a.until("done");
  // Its side stops reading, so it never answers the close: a lost Wi-Fi looks like this.
  (a.ws as unknown as { _socket: { pause(): void } })._socket.pause();
  await sleep(1_300);
  pepe.book.raiseSigned(c.channel, 5_000n);
  assert.equal((await pepe.ask(srv.url, pepe.current()!, "x", 5)).tokens, 5);
  w.close();
});

test("R2: a provider that keeps inventing old debt costs one extra deposit a day, and one that lowered its price is still served", async () => {
  const w = world();
  const pepe = w.pepe();
  const liar = fakeProvider((send, open) => send(ready(BigInt(open.resume?.amount ?? 0), { unpaid: "32001" })));
  for (let i = 0; i < 6; i++) await assert.rejects(pepe.ask(liar.url, await pepe.ensureChannel(DEPOSIT), "x", 5), /more than Pepe accepts/);
  assert.equal(w.chain.invokes.filter((x) => x.method === "open").length, 2);
  assert.equal(liar.vouchers().length, 0, "nothing is signed for it");
  liar.close();
  w.close();

  // Five tokens stay unpaid at the old price. The provider restarts ten times cheaper: Pepe pays them and stays.
  const v = world();
  const old = v.provider();
  const p2 = v.pepe();
  const c = await p2.ensureChannel(DEPOSIT);
  const gone = await client(old.url);
  gone.say({ type: "open", channel: c.channel, prompt: "x", maxTokens: 5 });
  await gone.until("done");
  gone.ws.terminate();
  await sleep(50);
  old.kill();
  const cheap = v.provider({ options: { pricePerToken: 100n } });
  assert.equal((await p2.ask(cheap.url, c, "x", 5)).settled, 5_000n);
  assert.equal(p2.book.get(c.channel)?.status, "open");
  v.close();
});

test("R5: a channel with only enough for an old debt pays it, and the next request tops up and is served", async () => {
  const w = world();
  const srv = w.provider();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(40_000n);
  await pepe.ask(srv.url, c, "x", 9);
  const gone = await client(srv.url);
  gone.say({ type: "open", channel: c.channel, prompt: "x", maxTokens: 31 });
  await gone.until("done");
  gone.ws.terminate();
  await sleep(50);
  const ask = async () => pepe.ask(srv.url, await pepe.ensureChannel(40_000n, undefined, () => {}, 5_000n), "x", 5);
  await assert.rejects(ask(), /no balance left/);
  for (let i = 0; i < 2; i++) assert.equal((await ask()).tokens, 5);
  w.close();
});

test("R6: one wrong 'balance 0' does not make the provider refuse a healthy channel", async () => {
  const w = world();
  const srv = w.provider();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  await pepe.ask(srv.url, c, "x", 5);
  const real = w.rpc.read;
  w.rpc.read = async (id) => ({ ...(await real(id)), balance: 0n });
  await srv.p.check();
  w.rpc.read = real;
  await srv.p.check();
  assert.equal((await pepe.ask(srv.url, await pepe.ensureChannel(DEPOSIT), "x", 5)).tokens, 5);
  w.close();
});

test("R7: a second provider process on the same data starts from the voucher the first one took", async () => {
  const w = world();
  const [a, b] = [w.provider(), w.provider()];
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  await pepe.ask(a.url, c, "x", 40);
  const twice = await client(b.url, { signer: w.signer, channel: c.channel });
  twice.say({ type: "open", channel: c.channel, prompt: "x", maxTokens: 40 });
  await twice.until("done");
  await sleep(50);
  assert.equal(w.cash(a.p.bestVoucher(c.channel)!) + w.cash(b.p.bestVoucher(c.channel)!), 80_000n, "80 tokens delivered, 80 paid");
  w.close();
});

test("a connection held open on one provider does not make it cash less than another process on the same folder was paid", async () => {
  for (const how of ["watch", "close"] as const) {
    const w = world();
    const a = w.provider();
    const c = await w.pepe().ensureChannel(DEPOSIT);
    const pay = { signer: w.signer, channel: c.channel };
    const held = await client(a.url, pay);
    held.say(openOn(c.channel, { maxTokens: 10 }));
    await held.until("done");
    await held.wait(() => a.p.bestVoucher(c.channel)?.amount === 10_000n);
    const b = w.provider();
    const other = await client(b.url, pay);
    other.say(openOn(c.channel, { maxTokens: 100 }));
    await other.until("done");
    await other.wait(() => b.p.bestVoucher(c.channel)?.amount === 110_000n);
    const cashed: unknown[] = [];
    (a.p as unknown as { sb: { invoke: unknown } }).sb.invoke = async (_ch: string, _m: string, args: xdr.ScVal[]) => {
      cashed.push(scValToNative(args[0]!));
      return { hash: "x", ledger: 1, returnValue: undefined };
    };
    if (how === "watch") {
      w.chain.channels.get(c.channel)!.closeAt = 999_999;
      await a.p.check();
    } else await a.p.close(c.channel);
    assert.deepEqual(cashed, [110_000n], how);
    w.close();
  }
});
