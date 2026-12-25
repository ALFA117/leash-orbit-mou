/**
 * The real Pepe and the real Provider over real WebSockets, on the fake chain. Not a test file itself
 * (the runner takes test/*.test.ts). Shared by the fuzz, hostile and chaos tests of the payment protocol.
 *
 * Both sides keep their files in `dir`, so "kill and restart" is a new Pepe or a new Provider on the same `dir`.
 */
import { mkdtempSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import WebSocket, { WebSocketServer } from "ws";
import { Pepe } from "../src/agent/pepe.ts";
import { type ChannelState, CommitmentSigner, type Voucher, verifyVoucher } from "../src/lib/channel.ts";
import type { Llm } from "../src/lib/llm.ts";
import type { AgentMsg, ProviderMsg } from "../src/lib/protocol.ts";
import { Provider, type ProviderEvents, type ProviderOptions } from "../src/provider/provider.ts";
import { fakeChain } from "./fake-chain.ts";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const tempDir = () => mkdtempSync(join(tmpdir(), "leash-protocol-"));
/** The voucher for `amount` that `s` signs on `channel`, as the wire carries it. */
export const voucher = (s: CommitmentSigner, channel: string, amount: bigint, network: string = Networks.TESTNET) => ({ amount: amount.toString(), sig: s.sign(channel, amount, network).sig });

/** mulberry32: the same seed gives the same attack. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { next, int, pick: <T>(xs: readonly T[]): T => xs[int(xs.length)]!, chance: (p: number) => next() < p };
}
export type Rng = ReturnType<typeof rng>;

/** One token (5 characters) per chunk, or `size` tokens, until the maximum. */
export const words = (size = 1, pauseMs = 0): Llm => ({
  name: "test",
  async stream(_p, max, onChunk, signal) {
    let n = 0;
    for (; n + size <= max && !signal.aborted; n += size) {
      await onChunk({ text: "abcde".repeat(size) });
      // A turn of the event loop between chunks, so vouchers and hang-ups are seen in between.
      await (pauseMs ? sleep(pauseMs) : new Promise<void>((r) => setImmediate(r)));
    }
    return { outputTokens: n, model: "test" };
  },
});

const running: WebSocketServer[] = [];
/** The voucher key of the world each provider belongs to, by the provider's address. */
const keyAt = new Map<string, CommitmentSigner>();
/** For a test file's `after`: a failed test does not reach its own close(), and its server would keep the run from ending. */
export function closeAll(): void {
  for (const wss of running) {
    for (const c of wss.clients) c.terminate();
    wss.close();
  }
}
/**
 * Servers here listen on every address (that is what makes the port known at once), and another program that
 * listens on 127.0.0.1 alone may hold the same port and answer instead. It happened. Few listen on ::1.
 */
const HERE = Object.values(networkInterfaces()).some((i) => i?.some((a) => a.address === "::1")) ? "[::1]" : "127.0.0.1";
const listen = (maxPayload?: number) => {
  const wss = new WebSocketServer({ port: 0, ...(maxPayload ? { maxPayload } : {}) });
  running.push(wss);
  return wss;
};

export interface WorldOptions {
  dir?: string;
  llm?: Llm;
  options?: ProviderOptions;
  events?: ProviderEvents;
}

export function world(o: WorldOptions = {}) {
  const dir = o.dir ?? tempDir();
  const signer = CommitmentSigner.random();
  const key = Keypair.random();
  const fake = fakeChain({ pinned: signer, provider: key.publicKey() });
  const { chain, dep } = fake;
  /** What the provider reads for a channel. Replace it to make the RPC slow, stale or lying. */
  const rpc = {
    read: async (id: string): Promise<ChannelState> => {
      const c = chain.channels.get(id);
      if (!c) throw Object.assign(new Error(`contract ${id} not found`), { code: 404 });
      return {
        channel: id, token: dep.usdc, from: c.from, to: c.to, commitmentKey: c.commitmentKey, refundWaitingPeriod: 12, wasmHash: "code",
        deposited: c.deposited, withdrawn: c.withdrawn, balance: c.refunded ? 0n : c.deposited - c.withdrawn, closeEffectiveAt: c.closeAt,
      };
    },
  };
  const sockets: WebSocketServer[] = [];
  /** A provider process: loads its vouchers from `dir`. */
  const provider = (over: WorldOptions = {}) => {
    process.env.LEASH_DATA_DIR = over.dir ?? dir;
    const p = new Provider(dep, key, over.events ?? o.events ?? {}, over.llm ?? o.llm ?? words(), (c) => rpc.read(c), { recheckMs: 1, ...o.options, ...over.options });
    const wss = listen(64 * 1024);
    sockets.push(wss);
    wss.on("connection", (ws) => p.handle(ws));
    const url = `ws://${HERE}:${(wss.address() as { port: number }).port}`;
    keyAt.set(url, signer);
    /** As if the process died: every socket is cut, nothing more is said. */
    const kill = () => {
      for (const c of wss.clients) c.terminate();
      wss.close();
    };
    return { p, url, kill, wss };
  };
  /** A Pepe process: loads its channel book from `dir`. */
  const pepe = (maxPrice?: bigint, at = dir) => {
    process.env.LEASH_DATA_DIR = at;
    return new Pepe(fake.actors(signer), maxPrice);
  };
  /**
   * What the channel contract does with a voucher at close: the signature must be the channel's, and only
   * what is in the channel can leave. Returns what the provider gets; throws where the contract would.
   */
  const cash = (v: Voucher): bigint => {
    const c = chain.channels.get(v.channel);
    if (!c) throw new Error("no such channel");
    if (!verifyVoucher(v, c.commitmentKey, Networks.TESTNET)) throw new Error("bad signature");
    if (v.amount > c.deposited) throw new Error("more than the channel holds");
    const payout = v.amount > c.withdrawn ? v.amount - c.withdrawn : 0n;
    c.withdrawn += payout;
    return payout;
  };
  const close = () => {
    for (const wss of sockets) {
      for (const c of wss.clients) c.terminate();
      wss.close();
    }
  };
  return { dir, signer, key, chain, dep, rpc, sb: fake.sb, provider, pepe, cash, close };
}

/**
 * A raw client: says anything, remembers everything. With `pay`, it signs for all it is sent. It answers
 * the provider's challenge with the world's voucher key, or with `prove` (which may answer nothing).
 */
export async function client(url: string, pay?: { signer: CommitmentSigner; channel: string }, prove = (channel: string, nonce: string): string | undefined => keyAt.get(url)?.prove(channel, nonce, Networks.TESTNET)) {
  const ws = new WebSocket(url);
  let opened = "";
  const got: ProviderMsg[] = [];
  let closed = false;
  ws.on("error", () => {});
  ws.on("close", () => (closed = true));
  const say = (m: unknown) => {
    if ((m as { type?: unknown } | null)?.type === "open") opened = String((m as { channel?: unknown }).channel);
    return put(m);
  };
  const put = (m: unknown) => ws.readyState === ws.OPEN && ws.send(typeof m === "string" || Buffer.isBuffer(m) ? m : JSON.stringify(m));
  ws.on("message", (r) => {
    const m = JSON.parse(String(r)) as ProviderMsg;
    if (m.type === "challenge") {
      const sig = prove(opened, m.nonce);
      if (sig !== undefined) put({ type: "proof", sig });
      return;
    }
    got.push(m);
    if (pay && m.type === "tokens") say({ type: "voucher", ...voucher(pay.signer, pay.channel, BigInt(m.owed)) });
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const wait = async (ok: () => boolean, ms = 3_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(2)) if (ok()) return;
    throw new Error(`waited ${ms} ms; got ${JSON.stringify(got.slice(-3))}`);
  };
  const until = async (type: ProviderMsg["type"]) => {
    await wait(() => got.some((m) => m.type === type));
    return got.find((m) => m.type === type)!;
  };
  return {
    ws, got, say, until, wait,
    ended: () => wait(() => closed),
    tokens: () => got.reduce((n, m) => n + (m.type === "tokens" ? m.tokens : 0), 0),
    reason: () => (got.find((m) => m.type === "error") as { reason: string } | undefined)?.reason,
  };
}

/** A hostile provider: `script` runs on Pepe's open and can send anything. */
export function fakeProvider(script: (send: (m: unknown) => void, open: Extract<AgentMsg, { type: "open" }>, ws: WebSocket) => void) {
  const wss = listen();
  const got: AgentMsg[] = [];
  wss.on("connection", (ws) => {
    ws.on("error", () => {});
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw)) as AgentMsg;
      got.push(m);
      if (m.type === "open") script((x) => ws.readyState === ws.OPEN && ws.send(typeof x === "string" ? x : JSON.stringify(x)), m, ws);
    });
  });
  return {
    url: `ws://${HERE}:${(wss.address() as { port: number }).port}`,
    got,
    vouchers: () => got.filter((m) => m.type === "voucher"),
    close: () => {
      for (const c of wss.clients) c.terminate();
      wss.close();
    },
  };
}
