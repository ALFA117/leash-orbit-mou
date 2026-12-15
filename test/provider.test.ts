/** The provider against a hostile agent, on a local WebSocket (no network needed). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import WebSocket, { WebSocketServer } from "ws";
import { Provider } from "../src/provider/provider.ts";
import { CommitmentSigner, type ChannelState } from "../src/lib/channel.ts";
import type { Llm } from "../src/lib/llm.ts";
import type { Deployment } from "../src/lib/config.ts";
import type { AgentMsg, ProviderMsg } from "../src/lib/protocol.ts";

process.env.LEASH_DATA_DIR = mkdtempSync(join(tmpdir(), "leash-provider-"));
const channel = StrKey.encodeContract(Buffer.alloc(32, 9));

/** Streams one-token chunks until told to stop. */
const endless: Llm = {
  name: "test",
  async stream(_p, max, onChunk, signal) {
    let n = 0;
    for (; n < max && !signal.aborted; n++) {
      await onChunk({ text: "abcde" });
      await new Promise((r) => setTimeout(r, 1));
    }
    return { outputTokens: n, model: "test" };
  },
};

function setup(over: Partial<ChannelState> = {}) {
  const key = Keypair.random();
  const signer = CommitmentSigner.random();
  const dep = { usdc: "USDC", provider: "other", rpcUrl: "https://rpc.invalid", networkPassphrase: Networks.TESTNET, channelWasmHash: "code" } as unknown as Deployment;
  const state = {
    channel, to: key.publicKey(), token: "USDC", commitmentKey: signer.publicHex,
    deposited: 5_000_000n, withdrawn: 0n, balance: 5_000_000n, refundWaitingPeriod: 12, closeEffectiveAt: undefined, wasmHash: "code", ...over,
  } as ChannelState;
  const provider = new Provider(dep, key, {}, endless, async () => state);
  const wss = new WebSocketServer({ port: 0 });
  wss.on("connection", (ws) => provider.handle(ws));
  const url = `ws://localhost:${(wss.address() as { port: number }).port}`;
  const connect = async () => {
    const ws = new WebSocket(url);
    const got: ProviderMsg[] = [];
    ws.on("message", (r) => got.push(JSON.parse(String(r)) as ProviderMsg));
    await new Promise((r) => ws.once("open", r));
    const say = (m: AgentMsg | Record<string, unknown>) => ws.send(JSON.stringify(m));
    const until = async (type: ProviderMsg["type"]) => {
      for (let i = 0; i < 200; i++) {
        const m = got.find((x) => x.type === type);
        if (m) return m;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`no "${type}" message; got ${JSON.stringify(got.slice(-2))}`);
    };
    return { ws, got, say, until };
  };
  return { provider, signer, connect, close: () => { for (const c of wss.clients) c.terminate(); wss.close(); } };
}
const open = { type: "open", channel, prompt: "hi", maxTokens: 400 };

test("a malformed voucher is refused and does not crash the provider", async () => {
  const s = setup();
  try {
    for (const bad of [{ amount: "not a number", sig: "00" }, { amount: "1000", sig: "zz" }, { amount: null, sig: null }]) {
      const c = await s.connect();
      c.say(open);
      await c.until("tokens");
      c.say({ type: "voucher", ...bad });
      await c.until("error");
    }
  } finally {
    s.close();
  }
});

test("a refused second connection does not unlock the channel for a third", async () => {
  const s = setup();
  try {
    const a = await s.connect();
    a.say(open);
    await a.until("ready");
    for (let i = 0; i < 2; i++) {
      const other = await s.connect();
      other.say(open);
      const e = await other.until("error");
      assert.match((e as { reason: string }).reason, /already in use/);
      await new Promise((r) => setTimeout(r, 50));
    }
  } finally {
    s.close();
  }
});

test("an invalid maxTokens is refused", async () => {
  const s = setup();
  try {
    for (const maxTokens of ["many", -1, 1.5, null]) {
      const c = await s.connect();
      c.say({ ...open, maxTokens });
      await c.until("error");
    }
  } finally {
    s.close();
  }
});

test("a channel whose refund wait is too short to cash in is refused", async () => {
  const s = setup({ refundWaitingPeriod: 1 });
  try {
    const c = await s.connect();
    c.say(open);
    const e = await c.until("error");
    assert.match((e as { reason: string }).reason, /refund wait/);
  } finally {
    s.close();
  }
});

test("a contract that only pretends to be a channel is refused", async () => {
  const s = setup({ wasmHash: "someone else's code" });
  try {
    const c = await s.connect();
    c.say(open);
    assert.match(((await c.until("error")) as { reason: string }).reason, /not a known channel/);
  } finally {
    s.close();
  }
});

test("free credit is per channel: hanging up and coming back does not refill it", async () => {
  const s = setup();
  try {
    const a = await s.connect();
    a.say({ ...open, maxTokens: 32 });
    await a.until("done");
    a.ws.close();
    await new Promise((r) => setTimeout(r, 50));

    const b = await s.connect();
    b.say({ ...open, maxTokens: 32 });
    assert.match(((await b.until("error")) as { reason: string }).reason, /32 tokens are still unpaid/);
    assert.equal(b.got.filter((m) => m.type === "tokens").length, 0);
    await new Promise((r) => setTimeout(r, 50));

    // Paying the debt with the resume voucher opens the window again.
    const v = s.signer.sign(channel, 32_000n, Networks.TESTNET);
    const c = await s.connect();
    c.say({ ...open, maxTokens: 10, resume: { amount: "32000", sig: v.sig } });
    assert.equal(((await c.until("ready")) as { paid: string }).paid, "32000");
    await c.until("done");
  } finally {
    s.close();
  }
});

test("an agent that stops paying never gets more than the credit window", async () => {
  const s = setup();
  try {
    const c = await s.connect();
    c.say(open);
    await new Promise((r) => setTimeout(r, 300));
    const got = c.got.reduce((n, m) => n + (m.type === "tokens" ? m.tokens : 0), 0);
    assert.equal(got, 32);
  } finally {
    s.close();
  }
});
