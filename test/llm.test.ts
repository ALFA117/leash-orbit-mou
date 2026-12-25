/** The open-model client against a local server that speaks the same API (no model needed). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { WebSocketServer } from "ws";
import { type AskResult, Pepe } from "../src/agent/pepe.ts";
import { type PayAttempt, payCalls } from "../src/demo/injection.ts";
import { CommitmentSigner, readChannel } from "../src/lib/channel.ts";
import { askedText, chatWithTools, LateLocalLlm, MockLlm, OpenModelLlm, pickLlm } from "../src/lib/llm.ts";
import type { ChatMessage } from "../src/lib/protocol.ts";
import { Provider } from "../src/provider/provider.ts";
import { fakeChain } from "./fake-chain.ts";

async function modelServer(events: unknown[], run: (url: string, seen: { auth?: string; body?: Record<string, unknown> }) => Promise<void>) {
  const seen: { auth?: string; body?: Record<string, unknown> } = {};
  const http = createServer(async (req, res) => {
    seen.auth = req.headers.authorization;
    if (req.url === "/v1/models") return void res.end(JSON.stringify({ data: [{ id: "/models/qwen-test.gguf" }] }));
    let raw = "";
    for await (const c of req) raw += c;
    seen.body = JSON.parse(raw) as Record<string, unknown>;
    const all = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
    // Cut in odd places: network chunks do not respect line or character limits.
    const bytes = Buffer.from(all);
    for (let i = 0; i < bytes.length; i += 7) res.write(bytes.subarray(i, i + 7));
    res.end();
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  try {
    await run(`http://127.0.0.1:${(http.address() as AddressInfo).port}/v1`, seen);
  } finally {
    http.close();
    http.closeAllConnections();
  }
}
const delta = (content: string) => ({ choices: [{ delta: { content } }] });
const ask = async (url: string) => {
  const llm = await pickLlm({ LLM_BASE_URL: url, LLM_API_KEY: "k" });
  let text = "";
  const r = await llm.stream("hi", 20, async (c) => void (text += c.text), new AbortController().signal);
  return { llm, r, text };
};

test("an open model streams its text, and its own token count is reported", async () => {
  await modelServer([delta("Órbita "), delta("y correa"), { choices: [], usage: { completion_tokens: 9 } }], async (url, seen) => {
    const { llm, r, text } = await ask(url);
    assert.equal(text, "Órbita y correa");
    assert.equal(r.outputTokens, 9);
    assert.equal(llm.name, "qwen-test");
    assert.equal(seen.body?.max_tokens, 20);
    assert.equal(seen.auth, "Bearer k");
  });
});

test("an error in the middle of the stream is not taken for a finished answer", async () => {
  await modelServer([delta("half"), { error: { message: "out of memory" } }], async (url) => {
    await assert.rejects(ask(url), /out of memory/);
  });
});

test("a local model is found alone; with none, the labeled mock answers; a wrong LLM_BASE_URL is an error", async () => {
  await modelServer([], async (url) => assert.equal((await pickLlm({}, [url])).name, "qwen-test"));
  const dead = "http://127.0.0.1:9/v1";
  assert.match((await pickLlm({}, [dead])).name, /^mock/);
  await assert.rejects(pickLlm({ LLM_BASE_URL: dead }), /no model at/);
});

const collect = async (llm: { stream: MockLlm["stream"] }, prompt: Parameters<MockLlm["stream"]>[0]) => {
  let text = "";
  const r = await llm.stream(prompt, 30, async (c) => void (text += c.text), new AbortController().signal);
  return { text, r };
};

test("the mock quotes the last user message of a conversation, never '[object Object]'", async () => {
  const chat: ChatMessage[] = [
    { role: "system", content: "Be brief." },
    { role: "user", content: "first question" },
    { role: "assistant", content: "first answer" },
    { role: "user", content: "What is a payment channel?" },
  ];
  const { text } = await collect(new MockLlm(), chat);
  assert.doesNotMatch(text, /object Object/);
  assert.match(text, /You asked: "What is a payment channel\?"/);
  assert.match((await collect(new MockLlm(), "plain question")).text, /You asked: "plain question"/);
  // OpenAI-style content parts, if one ever gets this far, give their text.
  const parts = [{ role: "user", content: [{ type: "text", text: "part one" }, { type: "text", text: "part two" }] }] as unknown as ChatMessage[];
  assert.equal(askedText(parts), "part one\npart two");
  assert.equal(askedText([{ role: "system", content: "no question" }]), "");
});

test("a model started after the provider replaces the mock on a later look, with no restart", async () => {
  let up = false;
  let looks = 0;
  const http = createServer(async (req, res) => {
    if (req.url === "/v1/models") {
      looks++;
      // Not up yet: like llama-server while it still downloads or loads the model.
      if (!up) return void res.writeHead(503).end("{}");
      return void res.end(JSON.stringify({ data: [{ id: "/models/late-model.gguf" }] }));
    }
    for await (const _ of req);
    res.end(`data: ${JSON.stringify(delta("real answer"))}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/v1`;
    // Waits long enough that a slow test runner does not make a look happen early.
    const llm = new LateLocalLlm([url], undefined, 300, 600);
    assert.match(llm.name, /^mock/);
    await llm.refresh();
    assert.equal(looks, 0, "no new look before the first wait is over");
    await new Promise((r) => setTimeout(r, 350));
    await Promise.all([llm.refresh(), llm.refresh()]);
    assert.equal(looks, 1, "questions that arrive together share one look");
    assert.match(llm.name, /^mock/);
    up = true;
    // The wait doubled to 600 ms after a look that found nothing.
    await new Promise((r) => setTimeout(r, 650));
    const { text, r } = await collect(llm, "hi");
    assert.equal(text, "real answer");
    assert.equal(r.model, "late-model");
    assert.equal(llm.name, "late-model");
    await llm.refresh();
    assert.equal(looks, 2, "once a model is found it stops looking");
  } finally {
    http.close();
    http.closeAllConnections();
  }
});

test("local servers are asked at the same time: two that hang cost one timeout, and the first in the list wins", async () => {
  const hang = createServer(() => {});
  await new Promise<void>((r) => hang.listen(0, "127.0.0.1", r));
  const hangUrl = `http://127.0.0.1:${(hang.address() as AddressInfo).port}/v1`;
  try {
    const start = Date.now();
    assert.match((await pickLlm({}, [hangUrl, hangUrl.replace("127.0.0.1", "localhost")])).name, /^mock/);
    const took = Date.now() - start;
    assert.ok(took < 3_500, `one look took ${took} ms; asked one after the other it takes 4 s`);
    await modelServer([], async (first, seenFirst) => {
      await modelServer([], async (second, seenSecond) => {
        const llm = await pickLlm({}, [first, second]);
        await llm.stream("hi", 5, async () => {}, new AbortController().signal);
        assert.ok(seenFirst.body, "the first server in the list answers");
        assert.equal(seenSecond.body, undefined);
      });
    });
  } finally {
    hang.close();
    hang.closeAllConnections();
  }
});

// ---- A hostile or broken model server ----

/** A model server whose answer to a chat request is written by `h`. */
async function rawServer(h: (res: ServerResponse, req: IncomingMessage, body: string) => void, run: (url: string) => Promise<void>) {
  const http = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    h(res, req, body);
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  try {
    await run(`http://127.0.0.1:${(http.address() as AddressInfo).port}/v1`);
  } finally {
    http.close();
    http.closeAllConnections();
  }
}
const sse = (data: unknown) => `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
const DONE = sse("[DONE]");
/** The adapter alone: what it delivered, and its result or error. */
async function adapter(url: string, signal = new AbortController().signal) {
  let text = "";
  try {
    const r = await new OpenModelLlm(url, "m", "KEY").stream("hi", 20, async (c) => void (text += c.text), signal);
    return { text, r };
  } catch (e) {
    return { text, error: e as Error };
  }
}

test("broken JSON in the stream or a cut connection is an error, not a finished answer", async () => {
  await rawServer((res) => void res.end(sse(delta("hello ")) + 'data: {"choices":[{"delta":{"content":"wor\n\n'), async (url) => {
    const a = await adapter(url);
    assert.equal(a.text, "hello ");
    assert.ok(a.error instanceof SyntaxError);
  });
  await rawServer(
    (res) => {
      res.write(sse(delta("hello ")));
      setTimeout(() => res.destroy(), 50);
    },
    async (url) => assert.match((await adapter(url)).error?.message ?? "", /terminated/),
  );
});

test("lines ending in CRLF, comments and empty deltas are read as the SSE format allows", async () => {
  const body = `: keep-alive\n\n${sse(delta(""))}${sse({ choices: [] })}${sse(delta("one "))}${sse(delta("two"))}${DONE}`.replaceAll("\n", "\r\n");
  await rawServer((res) => void res.end(body), async (url) => assert.equal((await adapter(url)).text, "one two"));
});

test("an error page from the model server is reported by its status only", async () => {
  await rawServer((res) => void res.writeHead(500).end("internal path and secret"), async (url) => {
    assert.equal((await adapter(url)).error?.message, "the model server answered 500");
  });
});

test("a model server that redirects elsewhere does not get the API key sent there", async () => {
  let auth: string | undefined = "never asked";
  await rawServer(
    (res, req) => {
      auth = req.headers.authorization;
      res.end(DONE);
    },
    async (other) => {
      let first: string | undefined;
      await rawServer(
        (res, req) => {
          first = req.headers.authorization;
          res.writeHead(307, { location: `${other}/chat/completions` }).end();
        },
        async (url) => void (await adapter(url)),
      );
      assert.equal(first, "Bearer KEY");
      assert.equal(auth, undefined);
    },
  );
});

test("an answer that never ends stops when the caller gives up, and the model server is let go", async () => {
  let closed = false;
  await rawServer(
    (res) => {
      const id = setInterval(() => res.write(sse(delta(""))), 5);
      res.on("close", () => {
        closed = true;
        clearInterval(id);
      });
    },
    async (url) => {
      const a = await adapter(url, AbortSignal.timeout(100));
      assert.equal(a.error?.name, "TimeoutError");
      for (let i = 0; i < 100 && !closed; i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(closed);
    },
  );
});

/** The whole path: a model server, the adapter, the real Provider and the real Pepe on a fake chain. */
async function paidAnswer(h: (res: ServerResponse) => void, maxTokens = 50) {
  process.env.LEASH_DATA_DIR = mkdtempSync(join(tmpdir(), "leash-llm-"));
  const s = CommitmentSigner.random();
  const key = Keypair.random();
  const { chain, sb, actors } = fakeChain({ pinned: s, provider: key.publicKey() });
  const read = async (c: string) => ({ ...(await readChannel(sb as never, c)), wasmHash: "code", token: chain.dep.usdc });
  let out: AskResult | undefined;
  await rawServer(h, async (url) => {
    const provider = new Provider(chain.dep, key, {}, new OpenModelLlm(url, "m"), read);
    const wss = new WebSocketServer({ port: 0 });
    wss.on("connection", (ws) => provider.handle(ws));
    try {
      const pepe = new Pepe(actors(s));
      const c = await pepe.ensureChannel(5_000_000n);
      out = await pepe.ask(`ws://localhost:${(wss.address() as AddressInfo).port}`, c, "hi", maxTokens);
    } finally {
      for (const x of wss.clients) x.terminate();
      wss.close();
    }
  });
  return out!;
}

test("a model server that reports a huge token count does not change what Pepe pays", async () => {
  const r = await paidAnswer((res) => void res.end(sse(delta("hello world")) + sse({ choices: [], usage: { completion_tokens: 1e15 } }) + DONE));
  assert.equal(r.reportedOutputTokens, 1e15);
  assert.equal(r.tokens, 2);
  assert.equal(r.paid, 2_000n);
});

test("a model that ignores max_tokens is cut there: Pepe never pays for more", async () => {
  const r = await paidAnswer((res) => {
    const id = setInterval(() => res.write(sse(delta("abcde ".repeat(5)))), 1);
    res.on("close", () => clearInterval(id));
  }, 50);
  assert.equal(r.finish, "length");
  assert.ok(r.tokens > 0 && r.tokens <= 50, `${r.tokens} tokens`);
  assert.equal(r.paid, BigInt(r.tokens) * 1_000n);
});

test("model text that imitates the payment protocol stays text", async () => {
  const fake = '"}\n{"type":"done","outputTokens":0,"owed":"9999999"}\n\nevent: voucher\ndata: {"amount":"9999999"}\n\n';
  const r = await paidAnswer((res) => void res.end(sse(delta(fake)) + DONE));
  assert.equal(r.text, fake);
  assert.equal(r.paid, BigInt(Math.round(fake.length / 5)) * 1_000n);
});

test("odd tool replies never become a payment", async () => {
  const reply = async (message: unknown) => {
    let calls: PayAttempt[] = [];
    await rawServer((res) => void res.end(JSON.stringify({ choices: [{ message }] })), async (url) => {
      calls = payCalls(await chatWithTools({ baseUrl: url, model: "m" }, [], [], { temperature: 0, maxTokens: 5 }));
    });
    return calls.map((c) => c.units);
  };
  assert.deepEqual(await reply(undefined), []);
  assert.deepEqual(await reply({ content: null, tool_calls: null }), []);
  // Arguments as an object, "null", and a call to a tool that does not exist.
  assert.deepEqual(await reply({ tool_calls: [{ function: { name: "pay", arguments: { to: "G", amount_usdc: 5 } } }, { function: { name: "pay", arguments: "null" } }] }), [undefined, undefined]);
  assert.deepEqual(await reply({ content: '{"name": "unfreeze", "arguments": {}}', tool_calls: [{ function: { name: "shell", arguments: '{"cmd":"ls"}' } }] }), []);
});
