/** The OpenAI-style API, used through the official OpenAI SDK. Real vouchers, no network. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import OpenAI from "openai";
import { WebSocketServer } from "ws";
import { Pepe, type AskResult, type SavedChannel } from "../src/agent/pepe.ts";
import { createGateway, MAX_WAITING, parseChatRequest, type GatewayOptions, type Pay } from "../src/gateway/gateway.ts";
import type { AgentActors } from "../src/lib/actors.ts";
import { CommitmentSigner, type ChannelState } from "../src/lib/channel.ts";
import type { Deployment } from "../src/lib/config.ts";
import { type Llm, MockLlm } from "../src/lib/llm.ts";
import type { Prompt } from "../src/lib/protocol.ts";
import { Provider } from "../src/provider/provider.ts";

process.env.LEASH_DATA_DIR = mkdtempSync(join(tmpdir(), "leash-gateway-"));
const hi = [{ role: "user" as const, content: "hi" }];
const answer: AskResult = { text: "hello", tokens: 1, vouchers: 1, paid: 1_000n, model: "m", finish: "stop" };

async function serve(o: GatewayOptions, run: (base: string, ai: OpenAI) => Promise<void>) {
  const server = createGateway(o);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await run(base, new OpenAI({ baseURL: `${base}/v1`, apiKey: o.apiKey ?? "any" }));
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/** Pepe and a provider joined by a real WebSocket; only the chain and the model are stand-ins. */
async function paidSetup(run: (pay: Pay, see: { prompts: Prompt[]; provider: Provider; channel: string }) => Promise<void>, model?: Llm) {
  const prompts: Prompt[] = [];
  const llm: Llm = model ?? {
    name: "test-model",
    async stream(p, max, onChunk, signal) {
      prompts.push(p);
      let n = 0;
      for (; n < max && n < 100 && !signal.aborted; n++) {
        await onChunk({ text: "abcde" });
        await new Promise((r) => setTimeout(r, 1));
      }
      return { outputTokens: n, model: "test-model", finish: n === max ? "length" : "stop" };
    },
  };
  const key = Keypair.random();
  const signer = CommitmentSigner.random();
  const channel = StrKey.encodeContract(Buffer.from(key.rawPublicKey()));
  const dep = { usdc: "USDC", provider: "other", rpcUrl: "https://rpc.invalid", networkPassphrase: Networks.TESTNET, channelWasmHash: "code" } as unknown as Deployment;
  const state = { channel, to: key.publicKey(), token: "USDC", commitmentKey: signer.publicHex, deposited: 5_000_000n, withdrawn: 0n, balance: 5_000_000n, refundWaitingPeriod: 12, wasmHash: "code" } as unknown as ChannelState;
  const provider = new Provider(dep, key, {}, llm, async () => state);
  const wss = new WebSocketServer({ port: 0 });
  wss.on("connection", (ws) => provider.handle(ws));
  const pepe = new Pepe({ sb: { passphrase: Networks.TESTNET }, dep: { provider: key.publicKey() }, commitment: signer } as unknown as AgentActors);
  const first: SavedChannel = { channel, provider: key.publicKey(), commitmentPublicHex: signer.publicHex, signed: "0", status: "open", openTx: "t", createdAt: Date.now() };
  pepe.book.put(first);
  try {
    await run((m, max, onText, signal) => pepe.ask(`ws://localhost:${(wss.address() as AddressInfo).port}`, pepe.current() ?? first, m, max, { onText, signal }), { prompts, provider, channel });
  } finally {
    for (const c of wss.clients) c.terminate();
    wss.close();
  }
}

/**
 * The provider's best voucher, once it holds `amount` (waits up to 5 s). "done" does not wait for the
 * last voucher, so an answer can end while that voucher is still on its way. The caller still asserts.
 */
async function bestVoucherSoon(see: { provider: Provider; channel: string }, amount: bigint): Promise<bigint | undefined> {
  const best = () => see.provider.bestVoucher(see.channel)?.amount;
  for (const end = Date.now() + 5_000; best() !== amount && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
  return best();
}

test("the official OpenAI SDK gets a paid answer, and the provider holds a voucher for exactly that", async () => {
  await paidSetup(async (pay, see) => {
    await serve({ pay }, async (_base, ai) => {
      const messages = [{ role: "developer" as const, content: "be brief" }, ...hi];
      const r = await ai.chat.completions.create({ model: "gpt-anything", messages, max_tokens: 20 });
      assert.equal(r.choices[0]?.message.content, "abcde".repeat(20));
      assert.equal(r.choices[0]?.finish_reason, "length");
      assert.equal(r.model, "test-model", "names the model that really answered");
      assert.equal(r.usage?.completion_tokens, 20);
      assert.deepEqual(see.prompts[0], [{ role: "system", content: "be brief" }, ...hi]);
      assert.equal(await bestVoucherSoon(see, 20_000n), 20_000n);
    });
  });
});

test("a conversation reaches the labeled mock through the whole paid path, and it quotes the last user message", async () => {
  await paidSetup(async (pay) => {
    await serve({ pay }, async (_base, ai) => {
      const messages = [
        { role: "system" as const, content: "be brief" },
        { role: "user" as const, content: "first question" },
        { role: "assistant" as const, content: "first answer" },
        { role: "user" as const, content: "What is a payment channel?" },
      ];
      const r = await ai.chat.completions.create({ model: "leash", messages, max_tokens: 40 });
      const text = r.choices[0]?.message.content ?? "";
      assert.doesNotMatch(text, /object Object/);
      assert.match(text, /You asked: "What is a payment channel\?"/);
      assert.match(r.model, /^mock/, "the answer names the mock");
    });
  }, new MockLlm());
});

test("streaming works through the SDK, and simultaneous requests take turns on one channel", async () => {
  await paidSetup(async (pay, see) => {
    await serve({ pay }, async (_base, ai) => {
      const one = async () => {
        let text = "";
        let tokens = 0;
        const s = await ai.chat.completions.create({ model: "leash", messages: hi, max_tokens: 500, stream: true, stream_options: { include_usage: true } });
        for await (const p of s) {
          text += p.choices[0]?.delta.content ?? "";
          tokens = p.usage?.completion_tokens ?? tokens;
        }
        return { text, tokens };
      };
      for (const r of await Promise.all([one(), one(), one()])) assert.deepEqual(r, { text: "abcde".repeat(100), tokens: 100 });
      assert.equal(await bestVoucherSoon(see, 300_000n), 300_000n);
    });
  });
});

test("an app that hangs up stops the spending, the paid part still counts, and the channel still works afterwards", async () => {
  await paidSetup(async (pay, see) => {
    await serve({ pay }, async (base, ai) => {
      // More hang-ups than the 32-token credit would survive if each one left debt behind.
      for (let i = 0; i < 40; i++) {
        const s = await ai.chat.completions.create({ model: "leash", messages: hi, stream: true });
        for await (const p of s) if (p.choices[0]?.delta.content) break;
      }
      const before = see.provider.bestVoucher(see.channel)!.amount;
      assert.ok(before < 40n * 50_000n, `stopped early, paid ${before}`);
      const r = await ai.chat.completions.create({ model: "leash", messages: hi, max_tokens: 10 });
      assert.equal(r.usage?.completion_tokens, 10);
      // Every voucher the provider holds shows up in the gateway's totals, cancelled answers included.
      const total = (await (await fetch(`${base}/leash`)).json()) as { answers: number; paid_usdc: number };
      assert.equal(total.answers, 41);
      const paid = BigInt(Math.round(total.paid_usdc * 1e7));
      assert.equal(await bestVoucherSoon(see, paid), paid);
    });
  });
});

test("other web pages, rebinding hosts and wrong keys never reach the money", async () => {
  let paid = 0;
  const pay: Pay = async () => (paid++, answer);
  await serve({ pay, apiKey: "right" }, async (base, ai) => {
    const body = JSON.stringify({ messages: hi });
    const post = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const r = request(`${base}/v1/chat/completions`, { method: "POST", headers }, (res) => (res.resume(), resolve(res.statusCode!)));
        r.on("error", reject);
        r.end(body);
      });
    const good = { "content-type": "application/json", authorization: "Bearer right" };
    assert.equal(await post({ ...good, origin: "https://evil.example" }), 403);
    assert.equal(await post({ ...good, host: "evil.example" }), 403);
    assert.equal(await post({ ...good, "content-type": "text/plain" }), 415);
    assert.equal(await post({ ...good, authorization: "Bearer wrong" }), 401);
    assert.equal(await post({ "content-type": "application/json" }), 401);
    assert.equal(paid, 0);
    await ai.chat.completions.create({ model: "leash", messages: hi });
    assert.equal(paid, 1);
  });
});

test("a refusal by the leash is a 402 for the app, and the SDK does not try again", async () => {
  let tries = 0;
  const pay: Pay = async () => {
    tries++;
    throw new Error("guard");
  };
  for (const status of [402, 502]) {
    tries = 0;
    await serve({ pay, describe: () => ({ status, message: "channel-guard #4105 BudgetExceeded" }) }, async (_b, ai) => {
      await assert.rejects(ai.chat.completions.create({ model: "leash", messages: hi, stream: true }), (e: InstanceType<typeof OpenAI.APIError>) => e.status === status && /4105/.test(e.message));
    });
    assert.equal(tries, 1);
  }
});

test("an answer that breaks halfway is an error in the stream, never a finished answer", async () => {
  const pay: Pay = async (_m, _x, onText) => {
    onText("half");
    throw new Error("the provider hung up before finishing");
  };
  await serve({ pay }, async (_b, ai) => {
    let text = "";
    await assert.rejects(async () => {
      for await (const p of await ai.chat.completions.create({ model: "leash", messages: hi, stream: true })) text += p.choices[0]?.delta.content ?? "";
    }, /hung up/);
    assert.equal(text, "half");
  });
});

test("the waiting line has an end", async () => {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const pay: Pay = async () => (await held, answer);
  await serve({ pay }, async (base) => {
    const post = () => fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: hi }) });
    // The held payment is released only once the 3 requests over the limit have been refused.
    let refused = 0;
    const all = Array.from({ length: MAX_WAITING + 3 }, async () => {
      const r = await post();
      if (r.status === 429 && ++refused === 3) release();
      return r;
    });
    const codes = (await Promise.all(all)).map((r) => r.status);
    assert.equal(codes.filter((c) => c === 200).length, MAX_WAITING);
    assert.equal(codes.filter((c) => c === 429).length, 3);
  });
});

test("what the gateway cannot honour is refused, not ignored", () => {
  const bad = (b: unknown, why: RegExp) => assert.throws(() => parseChatRequest(JSON.stringify(b)), why);
  bad({ messages: hi, tools: [{ type: "function" }] }, /tools/);
  bad({ messages: hi, stop: "x" }, /stop/);
  bad({ messages: hi, n: 2 }, /one answer/);
  bad({ messages: hi, response_format: { type: "json_object" } }, /only text/);
  bad({ messages: hi, max_tokens: -1 }, /max_tokens/);
  bad({ messages: [{ role: "tool", content: "x" }] }, /role "tool"/);
  bad({ messages: [null] }, /role/);
  bad({ messages: [{ role: "user", content: [{ type: "image_url" }] }] }, /only text/);
  bad({ messages: [{ role: "user", content: "x".repeat(20_001) }] }, /too long/);
  bad({ messages: [] }, /at least one/);
  bad(null, /messages/);
  assert.throws(() => parseChatRequest("{"), /valid JSON/);
  assert.equal(parseChatRequest(JSON.stringify({ messages: hi, tools: [], max_tokens: 99_999 })).maxTokens, 2_048);
  assert.equal(parseChatRequest(JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }] })).messages[0]?.content, "a\nb");
});

test("a body over the limit gets the 413, not a cut connection", async () => {
  await serve({ pay: async () => answer }, async (base) => {
    const body = JSON.stringify({ messages: [{ role: "user", content: "x".repeat(1_500_000) }] });
    for (let i = 0; i < 20; i++) {
      const r = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body });
      assert.equal(r.status, 413);
      await r.text();
    }
  });
});
