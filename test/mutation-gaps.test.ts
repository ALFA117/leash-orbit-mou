/**
 * Checks on the money paths that no other test held. Each one was found by breaking the code by hand
 * (one small change at a time) and seeing the whole suite still pass: docs/evidence/testing/infra.md.
 * The provider runs on a socket in memory and Pepe on a local WebSocket: no network, no keys of ours.
 */
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { type WebSocket, WebSocketServer } from "ws";
import { CancelledError, Pepe, type SavedChannel } from "../src/agent/pepe.ts";
import { CREDIT_TOKENS, MIN_REFUND_WAIT, Provider, type ProviderEvents, type ProviderOptions } from "../src/provider/provider.ts";
import { type ChannelState, CommitmentSigner } from "../src/lib/channel.ts";
import type { Deployment } from "../src/lib/config.ts";
import type { Llm } from "../src/lib/llm.ts";
import { DEFAULT_MAX_INPUT_TOKENS, maxInputTokensFromEnv } from "../src/lib/price.ts";
import { type AgentMsg, MAX_PROMPT_CHARS, parseAgentMsg, type ProviderMsg } from "../src/lib/protocol.ts";
import { FEE_MIN, feeAccountProblem, parseTry } from "../src/live/try.ts";
import { fakeChain } from "./fake-chain.ts";
import { fakeRpc } from "./fake-rpc.ts";

process.env.LEASH_DATA_DIR = mkdtempSync(join(tmpdir(), "leash-gaps-"));
const channel = StrKey.encodeContract(Buffer.alloc(32, 9));
const PRICE = 1_000n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The half of a WebSocket the provider uses, in memory. */
class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readyState = 1;
  readonly got: ProviderMsg[] = [];
  send(data: string): void {
    this.got.push(JSON.parse(data) as ProviderMsg);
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

const sockets: FakeSocket[] = [];
const servers: WebSocketServer[] = [];
after(() => {
  // An open answer waits up to 5 s for a voucher: hang up, so the run ends at once.
  for (const ws of sockets) ws.close();
  for (const wss of servers) {
    for (const c of wss.clients) c.terminate();
    wss.close();
  }
});

/** One-token pieces: `plan.pieces` of them, or until it is told to stop. It ignores the maximum when `plan.rude` is set. */
interface Plan {
  pieces: number;
  rude?: boolean;
  /** Runs before each piece. */
  before?: (i: number) => void;
}

function setup(over: Partial<ChannelState> = {}, options: ProviderOptions = {}, events: ProviderEvents = {}, key = Keypair.random()) {
  const signer = CommitmentSigner.random();
  const dep = { usdc: "USDC", provider: "other", rpcUrl: "https://rpc.invalid", networkPassphrase: Networks.TESTNET, channelWasmHash: "code" } as unknown as Deployment;
  const state = {
    channel, to: key.publicKey(), token: "USDC", commitmentKey: signer.publicHex,
    deposited: 5_000_000n, withdrawn: 0n, balance: 5_000_000n, refundWaitingPeriod: 12, closeEffectiveAt: undefined, wasmHash: "code", ...over,
  } as ChannelState;
  const plan: Plan = { pieces: Infinity };
  const ran = { times: 0 };
  const llm: Llm = {
    name: "test",
    async stream(_p, max, onChunk, signal) {
      ran.times++;
      let n = 0;
      for (; n < plan.pieces && (plan.rude || n < max) && !signal.aborted; n++) {
        plan.before?.(n);
        await onChunk({ text: "abcde" });
      }
      return { outputTokens: n, model: "test" };
    },
  };
  const make = () => new Provider(dep, key, events, llm, async (c) => ({ ...state, channel: c }), { voucherMs: 300, ...options });
  const provider = make();
  const connect = (p = provider) => {
    const ws = new FakeSocket();
    sockets.push(ws);
    p.handle(ws as unknown as WebSocket);
    const say = (m: unknown) => void ws.emit("message", Buffer.from(JSON.stringify(m)));
    // As Pepe does: prove who holds the channel's voucher key when the provider asks.
    const keep = ws.send.bind(ws);
    ws.send = (data) => {
      const m = JSON.parse(data) as ProviderMsg;
      if (m.type !== "challenge") return keep(data);
      setImmediate(() => say({ type: "proof", sig: signer.prove(channel, m.nonce, Networks.TESTNET) }));
    };
    const until = async (done: () => boolean, what: string) => {
      for (let i = 0; i < 400; i++) {
        if (done()) return;
        await sleep(5);
      }
      throw new Error(`never saw ${what}; got ${JSON.stringify(ws.got.slice(-2))}`);
    };
    const seen = (type: ProviderMsg["type"]) => ws.got.find((m) => m.type === type);
    const tokens = () => ws.got.reduce((n, m) => n + (m.type === "tokens" ? m.tokens : 0), 0);
    return {
      ws,
      say,
      tokens,
      open: (more: object = {}) => say({ type: "open", channel, prompt: "hi", maxTokens: 400, ...more }),
      voucher: (amount: bigint, by = signer) => say({ type: "voucher", ...sig(amount, by) }),
      seen: async (type: ProviderMsg["type"]) => {
        await until(() => seen(type) !== undefined, `"${type}"`);
        return seen(type)!;
      },
      reason: async () => {
        await until(() => seen("error") !== undefined, "an error");
        return (seen("error") as { reason: string }).reason;
      },
      /** Waits for `n` tokens, then a moment more: exactly that many arrive. */
      exactly: async (n: number, why: string) => {
        await until(() => tokens() >= n, `${n} tokens`);
        await sleep(30);
        assert.equal(tokens(), n, why);
      },
    };
  };
  const sig = (amount: bigint, by = signer) => ({ amount: amount.toString(), sig: by.sign(channel, amount, Networks.TESTNET).sig });
  return { provider, restart: make, state, plan, ran, connect, sig };
}

/** Leaves `n` tokens delivered and unpaid on the channel. */
async function leaveDebt(s: ReturnType<typeof setup>, n: number): Promise<void> {
  s.plan.pieces = n;
  const c = s.connect();
  c.open();
  await c.seen("done");
  assert.equal(c.tokens(), n);
  c.ws.close();
  s.plan.pieces = Infinity;
}

// --- What the provider reads from an agent ---

test("an agent's message is refused unless every field is right", () => {
  const good = { type: "open", channel, prompt: "hi", maxTokens: 5 };
  const sig = "ab".repeat(64);
  const read = (m: unknown) => parseAgentMsg(JSON.stringify(m));
  assert.ok(read(good));
  assert.ok(read({ ...good, resume: { amount: "1", sig } }));
  assert.ok(read({ type: "voucher", amount: "1", sig }));
  for (const [what, m] of Object.entries({
    "a signature one byte short": { type: "voucher", amount: "1", sig: sig.slice(2) },
    "a signature one byte long": { type: "voucher", amount: "1", sig: `${sig}ab` },
    "a negative amount": { type: "voucher", amount: "-1", sig },
    "no tokens asked": { ...good, maxTokens: 0 },
    "a negative maximum": { ...good, maxTokens: -1 },
    "a resume with no signature": { ...good, resume: { amount: "1" } },
    "a resume that is not a voucher": { ...good, resume: "all of it" },
    "a prompt one character too long": { ...good, prompt: "x".repeat(MAX_PROMPT_CHARS + 1) },
    "a conversation one character too long": { ...good, prompt: [{ role: "user", content: "x".repeat(MAX_PROMPT_CHARS) }, { role: "user", content: "x" }] },
    "501 messages": { ...good, prompt: Array.from({ length: 501 }, () => ({ role: "user", content: "" })) },
    "an unknown role": { ...good, prompt: [{ role: "tool", content: "x" }] },
  }))
    assert.equal(read(m), undefined, what);
  assert.ok(read({ ...good, prompt: "x".repeat(MAX_PROMPT_CHARS) }), "the longest prompt is still read");
  assert.ok(read({ ...good, prompt: Array.from({ length: 500 }, () => ({ role: "user", content: "" })) }), "500 messages are still read");
});

test("MAX_INPUT_TOKENS may be the largest prompt an open can carry, and not one more", () => {
  const name = "LEASH_TEST_MAX_INPUT";
  try {
    process.env[name] = String(DEFAULT_MAX_INPUT_TOKENS);
    assert.equal(maxInputTokensFromEnv(name), DEFAULT_MAX_INPUT_TOKENS);
    process.env[name] = String(DEFAULT_MAX_INPUT_TOKENS + 1);
    assert.throws(() => maxInputTokensFromEnv(name), /must be a whole number/);
  } finally {
    delete process.env[name];
  }
});

// --- Which channels the provider serves ---

test("a channel that pays someone else, or in another token, is refused", async () => {
  for (const [over, why] of [
    [{ to: Keypair.random().publicKey() }, /does not pay this provider/],
    [{ token: "OTHER" }, /not in USDC/],
  ] as const) {
    const s = setup(over);
    const c = s.connect();
    c.open();
    assert.match(await c.reason(), why);
    assert.equal(s.ran.times, 0, "the model never ran");
  }
});

test("a channel with exactly the shortest refund wait is served", async () => {
  const s = setup({ refundWaitingPeriod: MIN_REFUND_WAIT });
  s.plan.pieces = 1;
  const c = s.connect();
  c.open();
  await c.seen("done");
});

// --- Which vouchers count as money ---

test("a voucher signed by another key is refused, and never becomes the best one", async () => {
  const s = setup();
  s.plan.pieces = 1;
  const c = s.connect();
  c.open();
  await c.seen("tokens");
  c.voucher(PRICE, CommitmentSigner.random());
  assert.match(await c.reason(), /bad voucher signature/);
  assert.equal(s.provider.bestVoucher(channel), undefined);
});

test("a resume voucher signed by another key is refused before the model runs", async () => {
  const s = setup();
  const c = s.connect();
  c.open({ resume: s.sig(10n * PRICE, CommitmentSigner.random()) });
  assert.match(await c.reason(), /bad voucher signature/);
  assert.equal(s.provider.bestVoucher(channel), undefined);
  assert.equal(s.ran.times, 0);
});

test("a voucher above the deposit is refused: the channel could not pay it", async () => {
  const s = setup();
  const c = s.connect();
  c.open({ resume: s.sig(s.state.deposited + 1n) });
  assert.match(await c.reason(), /exceeds the channel deposit/);
  assert.equal(s.provider.bestVoucher(channel), undefined);
});

test("a voucher must go up, and never above what is owed", async () => {
  for (const [amount, why] of [
    [PRICE, /does not increase/],
    [3n * PRICE, /exceeds what is owed/],
  ] as const) {
    const s = setup();
    s.plan.pieces = 2;
    const c = s.connect();
    c.open();
    await c.seen("done");
    c.voucher(PRICE);
    assert.equal(s.provider.bestVoucher(channel)?.amount, PRICE);
    c.voucher(amount);
    assert.match(await c.reason(), why);
    assert.equal(s.provider.bestVoucher(channel)?.amount, PRICE);
  }
});

test("a voucher that arrives after a close was seen is not kept", async () => {
  const s = setup();
  s.plan.pieces = 1;
  const c = s.connect();
  c.open();
  await c.seen("done");
  s.state.closeEffectiveAt = 999;
  await s.provider.check();
  assert.match(await c.reason(), /channel is closing/);
  c.voucher(PRICE);
  assert.equal(s.provider.bestVoucher(channel), undefined);
});

test("a resume of what is already paid is not reported as a new payment", async () => {
  const paid: bigint[] = [];
  const s = setup({}, {}, { onVoucher: (v) => paid.push(v.amount) });
  s.plan.pieces = 1;
  for (let i = 0; i < 2; i++) {
    const c = s.connect();
    c.open({ resume: s.sig(PRICE) });
    await c.seen("done");
    c.ws.close();
  }
  assert.deepEqual(paid, [PRICE]);
});

test("the watcher reports only the new money as cashed, not what an earlier settle took", async () => {
  const cashed: bigint[] = [];
  const s = setup({ withdrawn: 4n * PRICE }, { soroban: { server: fakeRpc({ ledger: 1_000 }).server, pollMs: 5 } }, { onCashed: (_c, amount) => cashed.push(amount) });
  s.plan.pieces = 6;
  const c = s.connect();
  c.open({ resume: s.sig(4n * PRICE) });
  await c.seen("done");
  c.voucher(10n * PRICE);
  assert.equal(s.provider.bestVoucher(channel)?.amount, 10n * PRICE);
  s.state.closeEffectiveAt = 1_005;
  await s.provider.check();
  assert.deepEqual(cashed, [6n * PRICE]);
});

// --- The credit window belongs to the channel ---

test("a debt from an earlier answer takes its part of the next credit window", async () => {
  const s = setup();
  await leaveDebt(s, 20);
  const c = s.connect();
  c.open();
  await c.exactly(CREDIT_TOKENS - 20, "20 tokens were already on credit");
  c.ws.close();
  const again = s.connect();
  again.open();
  assert.match(await again.reason(), new RegExp(`${CREDIT_TOKENS} tokens are still unpaid`));
});

test("paying for a new answer does not forgive the debt of an earlier one", async () => {
  const s = setup();
  await leaveDebt(s, 20);
  s.plan.pieces = 5;
  const c = s.connect();
  c.open();
  await c.seen("done");
  c.voucher(5n * PRICE);
  assert.equal(s.provider.bestVoucher(channel)?.amount, 5n * PRICE);
  c.ws.close();
  s.plan.pieces = Infinity;
  const next = s.connect();
  next.open();
  await next.exactly(CREDIT_TOKENS - 20, "the 20 old tokens are still owed");
});

test("a resume that pays part of a debt leaves the rest owed", async () => {
  const s = setup();
  await leaveDebt(s, 20);
  const c = s.connect();
  c.open({ resume: s.sig(5n * PRICE) });
  await c.exactly(CREDIT_TOKENS - 15, "15 of the 20 tokens are still owed");
});

test("a debt survives a restart of the provider", async () => {
  const s = setup();
  await leaveDebt(s, CREDIT_TOKENS);
  const c = s.connect(s.restart());
  c.open();
  assert.match(await c.reason(), /still unpaid on this channel/);
});

test("text that can no longer be delivered is not sent and not owed", async () => {
  const s = setup();
  const c = s.connect();
  s.plan.before = (i) => {
    if (i === 3) c.ws.readyState = c.ws.CLOSING;
  };
  c.open();
  await c.exactly(3, "nothing is sent once the agent is hanging up");
  c.ws.close();
  s.plan.before = undefined;
  const next = s.connect();
  next.open();
  await next.exactly(CREDIT_TOKENS - 3, "only the 3 tokens that were sent are owed");
});

// --- How much an answer may cost ---

test("an answer never costs more than the channel has left", async () => {
  const s = setup({ deposited: 5n * PRICE });
  s.plan.pieces = 3;
  const a = s.connect();
  a.open();
  await a.seen("done");
  a.voucher(3n * PRICE);
  a.ws.close();
  s.plan.pieces = Infinity;
  const b = s.connect();
  b.open();
  await b.seen("done");
  assert.equal(b.tokens(), 2, "5 tokens were deposited and 3 are paid");
});

test("a model that ignores the maximum is cut at it", async () => {
  const s = setup();
  s.plan.pieces = 20;
  s.plan.rude = true;
  const c = s.connect();
  c.open({ maxTokens: 3 });
  assert.equal(((await c.seen("done")) as { finish?: string }).finish, "length");
  assert.equal(c.tokens(), 3);
});

test("a prompt paid in part does not start the model", async () => {
  const s = setup({}, { inputPricePerToken: PRICE });
  s.plan.pieces = 1;
  const c = s.connect();
  c.open({ prompt: "x".repeat(50) }); // 10 input tokens
  await c.seen("tokens");
  c.voucher(5n * PRICE);
  await sleep(30);
  assert.equal(s.ran.times, 0, "half the prompt is not enough");
  c.voucher(10n * PRICE);
  await c.seen("done");
  assert.equal(s.ran.times, 1);
});

// --- What Pepe signs ---

/** A provider that sends its messages at once after the "open". */
function scripted(...msgs: ProviderMsg[]) {
  const wss = new WebSocketServer({ port: 0 });
  servers.push(wss);
  const got: AgentMsg[] = [];
  wss.on("connection", (ws) =>
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw)) as AgentMsg;
      got.push(m);
      if (m.type === "open") for (const x of msgs) ws.send(JSON.stringify(x));
    }),
  );
  return { url: `ws://localhost:${(wss.address() as { port: number }).port}`, got, vouchers: () => got.filter((m) => m.type === "voucher") };
}
const ready = (paid: string): ProviderMsg => ({ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "test", paid });

function pepeAndChannel(signed = "0") {
  const key = CommitmentSigner.random();
  const { chain, actors, dep } = fakeChain({ pinned: key });
  const pepe = new Pepe(actors(key));
  const c: SavedChannel = { channel: StrKey.encodeContract(Keypair.random().rawPublicKey()), provider: dep.provider, commitmentPublicHex: key.publicHex, signed, status: "open", createdAt: Date.now() };
  pepe.book.put(c);
  return { pepe, c, chain, dep };
}

test("Pepe stops when the provider says less was paid than Pepe signed", async () => {
  const { pepe, c } = pepeAndChannel("5000");
  const p = scripted(ready("0"), { type: "tokens", text: "abcde", tokens: 1, owed: "1000" });
  await assert.rejects(pepe.ask(p.url, c, "hi", 50), /says 0 is paid, but Pepe signed 5000/);
  assert.equal(p.vouchers().length, 0);
});

test("Pepe never starts below what its book says it signed, even with an older record in hand", async () => {
  const { pepe, c } = pepeAndChannel("9000");
  const p = scripted(ready("9000"), { type: "tokens", text: "abcde", tokens: 1, owed: "10000" }, { type: "done", outputTokens: 1, owed: "10000" });
  const r = await pepe.ask(p.url, { ...c, signed: "0" }, "hi", 50);
  assert.equal(r.paid, 1000n);
  assert.equal((p.got[0] as { resume?: { amount: string } }).resume?.amount, "9000");
});

test("text sent before a price is refused and never shown", async () => {
  const { pepe, c } = pepeAndChannel();
  const p = scripted({ type: "tokens", text: "free text", tokens: 0, owed: "0" }, { type: "done", outputTokens: 0, owed: "0" });
  let shown = "";
  await assert.rejects(pepe.ask(p.url, c, "hi", 50, { onText: (t) => (shown += t) }), /tokens before a price/);
  assert.equal(shown, "");
});

test("after a cancel, Pepe still owns up to the tokens that were on their way", async () => {
  const { pepe, c } = pepeAndChannel();
  const p = scripted(ready("0"), { type: "tokens", text: "abcde", tokens: 1, owed: "1000" }, { type: "tokens", text: "fghij", tokens: 1, owed: "2000" });
  const stop = new AbortController();
  await assert.rejects(pepe.ask(p.url, c, "hi", 50, { signal: stop.signal, onVoucher: () => stop.abort() }), (e: unknown) => e instanceof CancelledError && e.partial.paid === 2000n);
  assert.equal(pepe.book.get(c.channel)?.signed, "2000", "the next answer's resume pays for both");
});

test("Pepe never asks for the refund before the waiting period is over", async () => {
  const { pepe, c, chain, dep } = pepeAndChannel();
  chain.channels.set(c.channel, { from: dep.pepeAccount, to: dep.provider, commitmentKey: c.commitmentPublicHex, deposited: 5000n, withdrawn: 0n, refunded: false });
  let closeAt = 0;
  // The fake ledger moves 5 at a time: with 6 to wait, the first look is one ledger early.
  chain.after = (i) => {
    if (i.method === "close_start") closeAt = chain.channels.get(c.channel)!.closeAt = chain.ledger + 6;
    if (i.method === "refund") assert.ok(chain.ledger >= closeAt, `refund at ledger ${chain.ledger}, but the wait ends at ${closeAt}`);
  };
  await pepe.reclaim(() => {}, dep.provider, 1);
  assert.deepEqual(chain.invokes.map((i) => i.method), ["close_start", "refund"]);
});

test("reclaiming two channels says what each one gave back and what the provider took", async () => {
  const { pepe, c, chain, dep } = pepeAndChannel();
  const other = { ...c, channel: StrKey.encodeContract(Keypair.random().rawPublicKey()), createdAt: c.createdAt + 1 };
  pepe.book.put(other);
  for (const id of [c.channel, other.channel]) chain.channels.set(id, { from: dep.pepeAccount, to: dep.provider, commitmentKey: c.commitmentPublicHex, deposited: 5000n, withdrawn: 0n, refunded: false });
  chain.after = (i) => {
    // The provider cashes 1,000 on the first channel as soon as Pepe starts its close; the close sends Pepe the rest.
    if (i.method === "close_start" && i.contract === c.channel) Object.assign(chain.channels.get(c.channel)!, { withdrawn: 1000n, refunded: true });
  };
  const r = await pepe.reclaim(() => {}, dep.provider, 1);
  assert.deepEqual(r.channels?.map((x) => [x.refunded, x.providerTook]), [[4000n, 1000n], [5000n, 0n]]);
});

// --- The try box ---

test("the try box refuses an amount of zero and a wait above 10,000,000 ledgers", () => {
  assert.throws(() => parseTry({ action: "transfer", usdc: "0" }), /usdc must be more than 0/);
  assert.throws(() => parseTry({ action: "open", wait: "10000001" }), /wait must be between/);
  assert.equal(parseTry({ action: "open", wait: "10000000" }).wait, 10_000_000);
});

test("XLM the fee account has on sale, or reserved for others, is not money for fees", () => {
  const reserve = 5_000_000n;
  const account = (extra: bigint, o: { selling?: bigint; numSponsoring?: number; numSponsored?: number }) => ({
    val: {
      type: "account",
      value: {
        balance: 2n * reserve + FEE_MIN + extra,
        seqNum: 1n,
        numSubEntries: 0,
        thresholds: Uint8Array.from([1, 0, 0, 0]),
        ext: { type: "v1", v1: { liabilities: { selling: o.selling ?? 0n }, ext: { type: "v2", v2: { numSponsoring: o.numSponsoring ?? 0, numSponsored: o.numSponsored ?? 0 } } } },
      },
    },
  });
  const short = /has less than 5 testnet XLM it can spend/;
  assert.equal(feeAccountProblem("G", account(0n, {})), null);
  assert.match(String(feeAccountProblem("G", account(0n, { selling: 1n }))), short);
  assert.match(String(feeAccountProblem("G", account(reserve - 1n, { numSponsoring: 1 }))), short);
  assert.equal(feeAccountProblem("G", account(-reserve, { numSponsored: 1 })), null, "an entry someone else sponsors frees its reserve");
});
