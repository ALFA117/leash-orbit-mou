/**
 * The input-token policy: the provider's MAX_INPUT_TOKENS and INPUT_PRICE_PER_TOKEN, and Pepe's
 * MAX_INPUT_PRICE_PER_TOKEN. Offline: a fake chain and a local WebSocket.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import WebSocket, { WebSocketServer } from "ws";
import { Pepe } from "../src/agent/pepe.ts";
import { CommitmentSigner, readChannel } from "../src/lib/channel.ts";
import type { Llm } from "../src/lib/llm.ts";
import { DEFAULT_MAX_INPUT_TOKENS, inputPriceFromEnv, inputTokens, maxInputTokensFromEnv } from "../src/lib/price.ts";
import { MAX_PROMPT_CHARS, parseProviderMsg, type ProviderMsg } from "../src/lib/protocol.ts";
import { Provider, type ProviderOptions } from "../src/provider/provider.ts";
import { fakeChain } from "./fake-chain.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function withEnv(vars: Record<string, string | undefined>, run: () => void): Promise<void> {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const set = (v: Record<string, string | undefined>) => {
    for (const [k, x] of Object.entries(v)) {
      if (x === undefined) delete process.env[k];
      else process.env[k] = x;
    }
  };
  set(vars);
  try {
    run();
  } finally {
    set(old);
  }
}

/** A provider and Pepe on a fake chain. `streams` counts how often the model was started. */
async function pair(providerOptions: ProviderOptions, pepeInputMax?: bigint) {
  process.env.LEASH_DATA_DIR = mkdtempSync(join(tmpdir(), "leash-input-"));
  const s = CommitmentSigner.random();
  const key = Keypair.random();
  const { chain, sb, actors } = fakeChain({ pinned: s, provider: key.publicKey() });
  let streams = 0;
  const llm: Llm = {
    name: "mock",
    async stream(_p, max, onChunk) {
      streams++;
      for (let n = 0; n < max; n++) await onChunk({ text: "abcde" });
      return { outputTokens: max, model: "mock", finish: "length" };
    },
  };
  const read = async (c: string) => ({ ...(await readChannel(sb as never, c)), wasmHash: "code", token: chain.dep.usdc });
  const provider = new Provider(chain.dep, key, {}, llm, read, providerOptions);
  const pepe = pepeInputMax === undefined ? new Pepe(actors(s)) : new Pepe(actors(s), undefined, pepeInputMax);
  const wss = new WebSocketServer({ port: 0 });
  wss.on("connection", (ws) => provider.handle(ws));
  const url = `ws://localhost:${(wss.address() as { port: number }).port}`;
  const close = () => {
    for (const x of wss.clients) x.terminate();
    wss.close();
  };
  return { provider, pepe, url, close, streams: () => streams };
}

test("input tokens use the same 5-characters rule as output, over every message", () => {
  assert.equal(inputTokens(""), 0);
  assert.equal(inputTokens("hi"), 1);
  assert.equal(inputTokens("x".repeat(100)), 20);
  assert.equal(inputTokens([{ role: "system", content: "x".repeat(50) }, { role: "user", content: "x".repeat(50) }]), 20);
  assert.equal(DEFAULT_MAX_INPUT_TOKENS, 4_000, "the most an open can carry");
  assert.equal(inputTokens("x".repeat(MAX_PROMPT_CHARS)), DEFAULT_MAX_INPUT_TOKENS, "so the default refuses nothing the protocol accepts");
});

test("the environment: input prices default to 0, MAX_INPUT_TOKENS to 4000, bad values stop the start", async () => {
  await withEnv({ INPUT_PRICE_PER_TOKEN: undefined, MAX_INPUT_TOKENS: undefined }, () => {
    assert.equal(inputPriceFromEnv("INPUT_PRICE_PER_TOKEN"), 0n);
    assert.equal(maxInputTokensFromEnv(), 4_000);
  });
  await withEnv({ INPUT_PRICE_PER_TOKEN: "0" }, () => assert.equal(inputPriceFromEnv("INPUT_PRICE_PER_TOKEN"), 0n));
  await withEnv({ INPUT_PRICE_PER_TOKEN: "0.0" }, () => assert.equal(inputPriceFromEnv("INPUT_PRICE_PER_TOKEN"), 0n));
  await withEnv({ INPUT_PRICE_PER_TOKEN: "1" }, () => assert.equal(inputPriceFromEnv("INPUT_PRICE_PER_TOKEN"), 1n));
  await withEnv({ INPUT_PRICE_PER_TOKEN: "0.0000002" }, () => assert.equal(inputPriceFromEnv("INPUT_PRICE_PER_TOKEN"), 2n));
  await withEnv({ INPUT_PRICE_PER_TOKEN: "2.0" }, () => assert.throws(() => inputPriceFromEnv("INPUT_PRICE_PER_TOKEN"), /above the 0\.01 USDC limit/));
  await withEnv({ MAX_INPUT_PRICE_PER_TOKEN: "-1" }, () => assert.throws(() => inputPriceFromEnv("MAX_INPUT_PRICE_PER_TOKEN"), /not a price/));
  await withEnv({ MAX_INPUT_TOKENS: "500" }, () => assert.equal(maxInputTokensFromEnv(), 500));
  for (const bad of ["0", "-5", "1.5", "lots", "4001"]) {
    await withEnv({ MAX_INPUT_TOKENS: bad }, () => assert.throws(() => maxInputTokensFromEnv(), /MAX_INPUT_TOKENS .* must be a whole number of tokens from 1 to 4000/, bad));
  }
});

test("'ready' carries an input price only with its count", () => {
  const ready = { type: "ready", pricePerToken: "2", creditTokens: 32, model: "m", paid: "0" };
  assert.deepEqual(parseProviderMsg(JSON.stringify({ ...ready, inputTokens: 7, inputPricePerToken: "1" })), { ...ready, inputTokens: 7, inputPricePerToken: "1" });
  assert.deepEqual(parseProviderMsg(JSON.stringify(ready)), ready, "a provider with free input speaks as before");
  assert.equal(parseProviderMsg(JSON.stringify({ ...ready, inputPricePerToken: "1" })), undefined, "a price without a count");
  assert.equal(parseProviderMsg(JSON.stringify({ ...ready, inputTokens: 7 })), undefined, "a count without a price");
  assert.equal(parseProviderMsg(JSON.stringify({ ...ready, inputTokens: -1, inputPricePerToken: "1" })), undefined);
  assert.equal(parseProviderMsg(JSON.stringify({ ...ready, inputTokens: 7, inputPricePerToken: 1 })), undefined);
});

test("a prompt above MAX_INPUT_TOKENS is refused before the model runs, and no voucher is asked", async () => {
  const p = await pair({ maxInputTokens: 10, inputPricePerToken: 1n }, 1n);
  try {
    const c = await p.pepe.ensureChannel(5_000_000n);
    // 55 characters: 11 tokens, one above the limit.
    await assert.rejects(p.pepe.ask(p.url, c, "x".repeat(55), 10), /provider: prompt too long: 11 input tokens, this provider takes at most 10/);
    await sleep(50);
    assert.equal(p.streams(), 0, "the model never ran");
    assert.equal(p.provider.bestVoucher(c.channel), undefined, "the provider holds no voucher");
    assert.equal(p.pepe.book.get(c.channel)?.signed, "0", "Pepe signed nothing");
  } finally {
    p.close();
  }
});

test("the refusal comes before 'ready', with no channel read", async () => {
  let reads = 0;
  process.env.LEASH_DATA_DIR = mkdtempSync(join(tmpdir(), "leash-input-"));
  const { chain } = fakeChain();
  const provider = new Provider(chain.dep, Keypair.random(), {}, {} as Llm, async () => {
    reads++;
    throw new Error("no read expected");
  }, { maxInputTokens: 10 });
  const wss = new WebSocketServer({ port: 0 });
  wss.on("connection", (ws) => provider.handle(ws));
  try {
    const ws = new WebSocket(`ws://localhost:${(wss.address() as { port: number }).port}`);
    const got: ProviderMsg[] = [];
    ws.on("message", (r) => got.push(JSON.parse(String(r)) as ProviderMsg));
    await new Promise((r) => ws.once("open", r));
    ws.send(JSON.stringify({ type: "open", channel: chain.dep.channelGuard, prompt: "x".repeat(100), maxTokens: 5 }));
    await new Promise((r) => ws.once("close", r));
    assert.deepEqual(got, [{ type: "error", reason: "prompt too long: 20 input tokens, this provider takes at most 10" }]);
    assert.equal(reads, 0);
  } finally {
    wss.close();
  }
});

test("a prompt at the limit is served; with no input price, Pepe pays output only, as before", async () => {
  const p = await pair({ maxInputTokens: 10, pricePerToken: 2n });
  try {
    const c = await p.pepe.ensureChannel(5_000_000n);
    const r = await p.pepe.ask(p.url, c, "x".repeat(50), 10);
    assert.equal(r.tokens, 10);
    assert.equal(r.paid, 20n, "10 output tokens at 2; the 10-token prompt is free");
  } finally {
    p.close();
  }
});

test("with INPUT_PRICE_PER_TOKEN, the prompt is billed in the first voucher, and both sides agree", async () => {
  // 1,000 per output token (the default), 300 per input token, a 40-token prompt.
  const p = await pair({ inputPricePerToken: 300n }, 300n);
  try {
    const c = await p.pepe.ensureChannel(5_000_000n);
    const amounts: bigint[] = [];
    const r = await p.pepe.ask(p.url, c, "x".repeat(200), 5, { onVoucher: (a) => amounts.push(a) });
    assert.equal(r.tokens, 5);
    assert.equal(r.paid, 40n * 300n + 5n * 1_000n, "40 input tokens at 300 + 5 output tokens at 1,000");
    assert.equal(amounts[0], 40n * 300n + 1_000n, "the first voucher pays the prompt and the first output token");
    await sleep(100);
    assert.equal(p.provider.bestVoucher(c.channel)?.amount, 17_000n);
    assert.equal(p.pepe.book.get(c.channel)?.signed, "17000");
  } finally {
    p.close();
  }
});

test("Pepe refuses a provider that charges for input above MAX_INPUT_PRICE_PER_TOKEN, before any voucher", async () => {
  // Default Pepe: 0, so any charge for the prompt is refused.
  for (const [providerAsks, pepeMax] of [
    [1n, undefined],
    [301n, 300n],
  ] as const) {
    const p = await pair({ inputPricePerToken: providerAsks }, pepeMax);
    try {
      const c = await p.pepe.ensureChannel(5_000_000n);
      await assert.rejects(p.pepe.ask(p.url, c, "hello there", 5), new RegExp(`asks ${providerAsks} per input token, more than the ${pepeMax ?? 0n} Pepe accepts`));
      await sleep(50);
      assert.equal(p.provider.bestVoucher(c.channel), undefined);
      assert.equal(p.pepe.book.get(c.channel)?.signed, "0");
    } finally {
      p.close();
    }
  }
});

test("a provider that raises its input price on a resumed channel is refused before Pepe pays more", async () => {
  const p = await pair({ inputPricePerToken: 100n }, 100n);
  try {
    const c = await p.pepe.ensureChannel(5_000_000n);
    assert.equal((await p.pepe.ask(p.url, c, "x".repeat(50), 2)).paid, 10n * 100n + 2n * 1_000n);
    await sleep(100);
    (p.provider as { inputPricePerToken: bigint }).inputPricePerToken = 101n;
    await assert.rejects(p.pepe.ask(p.url, p.pepe.book.get(c.channel)!, "x".repeat(50), 2), /asks 101 per input token/);
    await sleep(100);
    assert.equal(p.pepe.book.get(c.channel)?.signed, "3000", "Pepe signed nothing new");
  } finally {
    p.close();
  }
});

test("Pepe pays only the input tokens it counts itself", async () => {
  const p = await pair({ inputPricePerToken: 100n }, 100n);
  try {
    const c = await p.pepe.ensureChannel(5_000_000n);
    // A provider that over-counts the prompt: Pepe stops on "ready", before any voucher.
    const handle = p.provider.handle.bind(p.provider);
    p.provider.handle = (ws) => {
      const send = ws.send.bind(ws);
      ws.send = ((data: string, ...rest: never[]) => {
        const m = JSON.parse(data) as { type: string; inputTokens?: number };
        if (m.type === "ready") m.inputTokens = (m.inputTokens ?? 0) + 1;
        return send(JSON.stringify(m), ...rest);
      }) as typeof ws.send;
      handle(ws);
    };
    await assert.rejects(p.pepe.ask(p.url, c, "x".repeat(50), 2), /the provider counts 11 input tokens, but the prompt has 10/);
    assert.equal(p.pepe.book.get(c.channel)?.signed, "0");
  } finally {
    p.close();
  }
});

test("the prompt's price counts against the channel: a deposit that cannot pay it is refused", async () => {
  const p = await pair({ inputPricePerToken: 10_000n }, 10_000n);
  try {
    // 0.05 USDC = 500,000 base units. A 4,000-token prompt at 10,000 costs 40,000,000: more than the channel holds.
    const c = await p.pepe.ensureChannel(500_000n);
    await assert.rejects(p.pepe.ask(p.url, c, "x".repeat(20_000), 5), /channel has no balance left/);
    assert.equal(p.streams(), 0);
  } finally {
    p.close();
  }
});

test("a prompt worth more than the credit window: the first batch goes on credit, then nothing more until it is paid", async () => {
  // 200 input tokens at 1,000 = 200,000, over the 32-token window (32,000). Pepe pays it in the first voucher.
  const p = await pair({ inputPricePerToken: 1_000n }, 1_000n);
  try {
    const c = await p.pepe.ensureChannel(5_000_000n);
    const r = await p.pepe.ask(p.url, c, "x".repeat(1_000), 40);
    assert.equal(r.tokens, 40);
    assert.equal(r.paid, 200_000n + 40_000n);
    // On the same channel, an agent that never pays gets one batch: the provider's risk is the prompt plus that batch.
    const ws = new WebSocket(p.url);
    const got: ProviderMsg[] = [];
    ws.on("message", (raw) => got.push(JSON.parse(String(raw)) as ProviderMsg));
    await new Promise((x) => ws.once("open", x));
    ws.send(JSON.stringify({ type: "open", channel: c.channel, prompt: "x".repeat(1_000), maxTokens: 40 }));
    await new Promise((x) => ws.once("close", x));
    const tokens = got.filter((m) => m.type === "tokens");
    assert.equal(tokens.length, 1, "one batch on credit");
    assert.equal((tokens[0] as { owed: string }).owed, String(240_000n + 200_000n + 1_000n), "the earlier answer, then the prompt and one token");
    assert.match((got.at(-1) as { reason: string }).reason, /no voucher within 5 s/);
  } finally {
    p.close();
  }
});
