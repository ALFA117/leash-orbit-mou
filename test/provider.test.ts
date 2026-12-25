/** The provider against a hostile agent, on a local WebSocket (no network needed). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Address, Keypair, Networks, StrKey, xdr } from "@stellar/stellar-sdk";
import WebSocket, { WebSocketServer } from "ws";
import { CREDIT_TOKENS, closeStarted, isClosing, Provider, type ProviderOptions } from "../src/provider/provider.ts";
import { CommitmentSigner, type ChannelState } from "../src/lib/channel.ts";
import type { Llm } from "../src/lib/llm.ts";
import type { Deployment } from "../src/lib/config.ts";
import type { Soroban } from "../src/lib/soroban.ts";
import type { AgentMsg, ProviderMsg } from "../src/lib/protocol.ts";
import { fakeRpc } from "./fake-rpc.ts";

process.env.LEASH_DATA_DIR = mkdtempSync(join(tmpdir(), "leash-provider-"));
const channel = StrKey.encodeContract(Buffer.alloc(32, 9));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Streams one-token chunks until told to stop. `before(i)` runs before chunk i. */
const chunks = (before: (i: number) => void = () => {}): Llm => ({
  name: "test",
  async stream(_p, max, onChunk, signal) {
    let n = 0;
    for (; n < max && !signal.aborted; n++) {
      before(n);
      await onChunk({ text: "abcde" });
      await sleep(1);
    }
    return { outputTokens: n, model: "test" };
  },
});
const endless = chunks();

interface Setup {
  llm?: Llm;
  /** Replaces the channel read; every call is counted either way. */
  read?: (c: string) => Promise<ChannelState>;
  options?: ProviderOptions;
}

function setup(over: Partial<ChannelState> = {}, o: Setup = {}) {
  const key = Keypair.random();
  const signer = CommitmentSigner.random();
  const dep = { usdc: "USDC", provider: "other", rpcUrl: "https://rpc.invalid", networkPassphrase: Networks.TESTNET, channelWasmHash: "code" } as unknown as Deployment;
  const state = {
    channel, to: key.publicKey(), token: "USDC", commitmentKey: signer.publicHex,
    deposited: 5_000_000n, withdrawn: 0n, balance: 5_000_000n, refundWaitingPeriod: 12, closeEffectiveAt: undefined, wasmHash: "code", ...over,
  } as ChannelState;
  let reads = 0;
  const read = async (c: string) => {
    reads++;
    return o.read ? o.read(c) : { ...state, channel: c };
  };
  const provider = new Provider(dep, key, {}, o.llm ?? endless, read, o.options);
  const wss = new WebSocketServer({ port: 0 });
  wss.on("connection", (ws) => provider.handle(ws));
  const url = `ws://localhost:${(wss.address() as { port: number }).port}`;
  /** With `pay`, the agent signs a voucher for everything it is sent, as Pepe does. */
  const connect = async (opts: { pay?: boolean } = {}) => {
    const ws = new WebSocket(url);
    const got: ProviderMsg[] = [];
    let asked = channel;
    const say = (m: AgentMsg | Record<string, unknown>) => {
      if (m.type === "open") asked = m.channel as string;
      ws.send(JSON.stringify(m));
    };
    ws.on("message", (r) => {
      const m = JSON.parse(String(r)) as ProviderMsg;
      // As Pepe does: prove who holds the voucher key before anything else.
      if (m.type === "challenge") return say({ type: "proof", sig: signer.prove(asked, m.nonce, Networks.TESTNET) });
      got.push(m);
      if (opts.pay && m.type === "tokens") say({ type: "voucher", amount: m.owed, sig: signer.sign(channel, BigInt(m.owed), Networks.TESTNET).sig });
    });
    await new Promise((r) => ws.once("open", r));
    const until = async (type: ProviderMsg["type"]) => {
      for (let i = 0; i < 200; i++) {
        const m = got.find((x) => x.type === type);
        if (m) return m;
        await sleep(10);
      }
      throw new Error(`no "${type}" message; got ${JSON.stringify(got.slice(-2))}`);
    };
    const tokens = () => got.reduce((n, m) => n + (m.type === "tokens" ? m.tokens : 0), 0);
    return { ws, got, say, until, tokens };
  };
  /** "done" does not wait for the last voucher: this does. */
  const paid = async (n: number) => {
    for (let i = 0; i < 200 && provider.bestVoucher(channel)?.amount !== BigInt(n) * 1_000n; i++) await sleep(10);
    assert.equal(provider.bestVoucher(channel)?.amount, BigInt(n) * 1_000n);
  };
  return { provider, signer, state, connect, paid, reads: () => reads, close: () => { for (const c of wss.clients) c.terminate(); wss.close(); } };
}
const reason = (m: ProviderMsg) => (m as { reason: string }).reason;
const open = { type: "open", channel, prompt: "hi", maxTokens: 400 };

test("a malformed voucher is refused and does not crash the provider", async () => {
  const s = setup();
  try {
    for (const [i, bad] of [{ amount: "not a number", sig: "00" }, { amount: "1000", sig: "zz" }, { amount: null, sig: null }].entries()) {
      const c = await s.connect();
      // A channel each: the tokens the last one left unpaid would refuse the next open.
      c.say({ ...open, channel: StrKey.encodeContract(Buffer.alloc(32, 20 + i)) });
      await c.until("tokens");
      const closed = new Promise<void>((x) => c.ws.once("close", () => x()));
      c.say({ type: "voucher", ...bad });
      assert.equal(reason(await c.until("error")), "malformed message");
      await closed;
      await sleep(20);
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

test("'ready' names the model found by refresh, so a model started after the provider is shown", async () => {
  let name = "mock (no model running)";
  const late: Llm = {
    get name() {
      return name;
    },
    refresh: async () => {
      name = "late-model";
    },
    stream: endless.stream,
  };
  const s = setup({}, { llm: late });
  try {
    const c = await s.connect({ pay: true });
    c.say(open);
    assert.equal(((await c.until("ready")) as { model: string }).model, "late-model");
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
  const s = setup({}, { options: { voucherMs: 200 } });
  try {
    const a = await s.connect();
    a.say({ ...open, maxTokens: 32 });
    await a.until("done");
    a.ws.close();
    await new Promise((r) => setTimeout(r, 50));

    const b = await s.connect();
    b.say({ ...open, maxTokens: 32 });
    assert.equal(((await b.until("ready")) as { unpaid?: string }).unpaid, "32000", "the debt is asked for first");
    assert.match(((await b.until("error")) as { reason: string }).reason, /32 tokens are still unpaid/);
    assert.equal(b.tokens(), 0);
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

test("a close seen in the middle of an answer stops it within one credit window", async () => {
  const FLIP = 50;
  let flipped = false;
  // The agent pays for every token; after 50 tokens Pepe starts a close on-chain.
  const s = setup({}, { llm: chunks((i) => {
    if (i === FLIP) {
      s.state.closeEffectiveAt = 2_000;
      flipped = true;
    }
  }) });
  try {
    const c = await s.connect({ pay: true });
    c.say({ ...open, maxTokens: 1_000 });
    assert.equal(reason(await c.until("error")), "channel is closing");
    assert.ok(flipped);
    const after = c.tokens() - FLIP;
    assert.ok(after >= 0 && after <= CREDIT_TOKENS, `${after} tokens were sent after the close started`);
    assert.equal(c.got.some((m) => m.type === "done"), false);
  } finally {
    s.close();
  }
});

test("the watcher ends a live answer as soon as it sees a close, and the channel is refused from then on", async () => {
  const s = setup();
  try {
    const c = await s.connect(); // never pays: stalls after the credit window, waiting up to 5 s for a voucher
    c.say(open);
    for (let i = 0; i < 100 && c.tokens() < CREDIT_TOKENS; i++) await sleep(10);
    assert.equal(c.tokens(), CREDIT_TOKENS);
    s.state.closeEffectiveAt = 2_000;
    const t0 = Date.now();
    await s.provider.check();
    assert.equal(reason(await c.until("error")), "channel is closing");
    assert.ok(Date.now() - t0 < 1_000, "ended by the watcher, not by the 5 s voucher timeout");

    const reads = s.reads();
    const again = await s.connect();
    again.say(open);
    assert.equal(reason(await again.until("error")), "channel rejected: channel is closing");
    assert.equal(s.reads(), reads, "refused from memory, without asking the RPC");
  } finally {
    s.close();
  }
});

test("an empty channel counts as closing", () => {
  assert.equal(isClosing({ closeEffectiveAt: undefined, balance: 1n }), false);
  assert.equal(isClosing({ closeEffectiveAt: 10, balance: 1n }), true);
  assert.equal(isClosing({ closeEffectiveAt: undefined, balance: 0n }), true);
});

test("a channel the RPC does not know is looked up twice, then answered from memory for 30 s", async () => {
  const s = setup({}, { read: async () => Promise.reject({ code: 404, message: "contract not found" }), options: { recheckMs: 5 } });
  try {
    const a = await s.connect();
    a.say(open);
    assert.equal(reason(await a.until("error")), "channel rejected: unknown channel");
    assert.equal(s.reads(), 2);
    await sleep(50);
    const b = await s.connect();
    b.say(open);
    assert.equal(reason(await b.until("error")), "channel rejected: unknown channel");
    assert.equal(s.reads(), 2);
  } finally {
    s.close();
  }
});

test("an RPC that does not answer is not remembered as a refusal", async () => {
  let fail = true;
  const s = setup({}, {
    read: async (c) => {
      if (fail) {
        fail = false;
        throw new Error("fetch failed");
      }
      return { ...s.state, channel: c };
    },
  });
  try {
    const a = await s.connect();
    a.say(open);
    assert.equal(reason(await a.until("error")), "channel rejected: could not read the channel on-chain");
    await sleep(50);
    const b = await s.connect();
    b.say({ ...open, maxTokens: 5 });
    await b.until("done");
  } finally {
    s.close();
  }
});

test("a channel ID that is not a contract address never reaches the RPC", async () => {
  const s = setup();
  try {
    for (const bad of ["not-a-contract", Keypair.random().publicKey(), "C".repeat(56), ""]) {
      const c = await s.connect();
      c.say({ ...open, channel: bad });
      const m = await c.until("error");
      assert.ok(["channel rejected: not a contract address", "malformed message"].includes(reason(m)), reason(m));
    }
    assert.equal(s.reads(), 0);
  } finally {
    s.close();
  }
});

test("before each new credit window the channel is read again", async () => {
  const checks: string[] = [];
  const closing = async (c: string) => {
    checks.push(c);
    return false;
  };
  const s = setup({}, { options: { closing } });
  try {
    const c = await s.connect({ pay: true });
    c.say({ ...open, maxTokens: 100 });
    await c.until("done");
    assert.equal(c.tokens(), 100);
    // Tokens 1-32 rest on the read that admitted the channel; 33, 65 and 97 each start a window.
    assert.deepEqual(checks, [channel, channel, channel]);
  } finally {
    s.close();
  }
});

test("no credit without a fresh look: a failed check ends the answer", async () => {
  const s = setup({}, { options: { closing: async () => Promise.reject(new Error("fetch failed")) } });
  try {
    const c = await s.connect({ pay: true });
    c.say({ ...open, maxTokens: 100 });
    assert.equal(reason(await c.until("error")), "could not check the channel on-chain");
    assert.equal(c.tokens(), CREDIT_TOKENS);
  } finally {
    s.close();
  }
});

test("one check of the channel that fails is asked again, and the paid answer goes on", async () => {
  let asked = 0;
  // every first try times out, every second one answers
  const s = setup({}, { options: { closing: async () => (++asked % 2 ? Promise.reject(new Error("timeout of 10000 ms exceeded")) : false) } });
  try {
    const c = await s.connect({ pay: true });
    c.say({ ...open, maxTokens: 100 });
    await c.until("done");
    assert.equal(c.tokens(), 100);
    assert.equal(asked, 6, "three windows, two tries each");
  } finally {
    s.close();
  }
});

test("closing the channel ends its live answer first and cashes the last voucher", async () => {
  const rpc = fakeRpc();
  const s = setup({}, { options: { soroban: { server: rpc.server, pollMs: 5 } } });
  try {
    const c = await s.connect({ pay: true });
    c.say({ ...open, maxTokens: 1_000 });
    for (let i = 0; i < 100 && !s.provider.bestVoucher(channel); i++) await sleep(10);
    const tx = await s.provider.close(channel);
    assert.match(tx.hash, /^[0-9a-f]{64}$/);
    assert.equal(reason(await c.until("error")), "channel is closing");
    assert.equal(rpc.sent.length, 1);
    // The voucher cashed is the best one the provider holds: no voucher was taken after the close began.
    const paid = s.provider.bestVoucher(channel)?.amount ?? 0n;
    assert.ok(paid > 0n && paid <= BigInt(c.tokens()) * 1_000n);
    const again = await s.connect();
    again.say(open);
    assert.equal(reason(await again.until("error")), "channel rejected: channel is closing");
  } finally {
    s.close();
  }
});

test("a close the network refuses leaves the channel usable", async () => {
  const bad = new xdr.TransactionResult({ feeCharged: 100n, result: xdr.TransactionResultResult.txBadSeq(), ext: xdr.TransactionResultExt.v0() });
  const rpc = fakeRpc({ send: [{ status: "ERROR", errorResult: bad }] });
  const s = setup({}, { options: { soroban: { server: rpc.server, pollMs: 5 } } });
  try {
    const c = await s.connect({ pay: true });
    c.say({ ...open, maxTokens: 10 });
    await c.until("done");
    await s.paid(10);
    c.ws.close();
    await sleep(50);
    await assert.rejects(s.provider.close(channel), /send failed: txBadSeq/);
    // Nothing changed on-chain, so the channel is served again.
    const again = await s.connect({ pay: true });
    again.say({ ...open, maxTokens: 5 });
    await again.until("done");
  } finally {
    s.close();
  }
});

test("the watcher cashes the best voucher during Pepe's refund wait", async () => {
  const rpc = fakeRpc({ ledger: 1_000 });
  const cashed: bigint[] = [];
  const s = setup({}, { options: { soroban: { server: rpc.server, pollMs: 5 } } });
  (s.provider.events as { onCashed?: (c: string, a: bigint) => void }).onCashed = (_c, amount) => cashed.push(amount);
  try {
    const c = await s.connect({ pay: true });
    c.say({ ...open, maxTokens: 10 });
    await c.until("done");
    await s.paid(10);
    s.state.closeEffectiveAt = 1_005; // Pepe's close_start: effective in 5 ledgers
    await s.provider.check();
    assert.deepEqual(cashed, [10_000n]);
    assert.equal(rpc.sent.length, 1);
  } finally {
    s.close();
  }
});

test("a settle whose follow-up check fails leaves the channel served", async () => {
  const rpc = fakeRpc();
  let checks = 0;
  const closing = async () => {
    checks++;
    throw new Error("fetch failed");
  };
  // maxTokens stays under one credit window, so only the check after the settle runs.
  const s = setup({}, { options: { closing, soroban: { server: rpc.server, pollMs: 5 } } });
  try {
    const c = await s.connect({ pay: true });
    c.say({ ...open, maxTokens: 10 });
    await c.until("done");
    await s.paid(10);
    c.ws.close();
    await sleep(50);
    const tx = await s.provider.close(channel, "settle");
    assert.match(tx.hash, /^[0-9a-f]{64}$/);
    assert.equal(checks, 1);
    const again = await s.connect({ pay: true });
    again.say({ ...open, maxTokens: 5 });
    await again.until("done");
  } finally {
    s.close();
  }
});

test("a settle that finds a close started marks the channel closing", async () => {
  const rpc = fakeRpc();
  let closed = false;
  const s = setup({}, { options: { closing: async () => closed, soroban: { server: rpc.server, pollMs: 5 } } });
  try {
    const c = await s.connect({ pay: true });
    c.say({ ...open, maxTokens: 10 });
    await c.until("done");
    await s.paid(10);
    c.ws.close();
    await sleep(50);
    closed = true;
    await s.provider.close(channel, "settle");
    const again = await s.connect();
    again.say(open);
    assert.equal(reason(await again.until("error")), "channel rejected: channel is closing");
  } finally {
    s.close();
  }
});

test("after done, a client that keeps the socket open is hung up on", async () => {
  const s = setup({}, { options: { afterDoneMs: 50 } });
  try {
    const c = await s.connect({ pay: true });
    const closed = new Promise<void>((r) => c.ws.once("close", () => r()));
    c.say({ ...open, maxTokens: 5 });
    await c.until("done");
    await closed;
    // The channel is free again for the next request.
    const again = await s.connect({ pay: true });
    again.say({ ...open, maxTokens: 5 });
    await again.until("done");
  } finally {
    s.close();
  }
});

test("closeStarted reads only the channel's storage, in one RPC call", async () => {
  const instance = (keys: string[]) => ({
    val: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.v0(),
        contract: new Address(channel).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
        val: xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32)),
            storage: keys.map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(k)]), val: xdr.ScVal.scvU32(7) })),
          }),
        ),
      }),
    ),
  });
  let calls = 0;
  const getContractData = (keys: string[]) => async () => {
    calls++;
    return instance(keys);
  };
  const sb = (keys: string[]) => ({ server: { getContractData: getContractData(keys) } }) as unknown as Soroban;
  assert.equal(await closeStarted(sb(["Token", "To", "RefundWaitingPeriod"]), channel), false);
  assert.equal(await closeStarted(sb(["Token", "To", "CloseEffectiveAtLedger"]), channel), true);
  assert.equal(calls, 2);
});
