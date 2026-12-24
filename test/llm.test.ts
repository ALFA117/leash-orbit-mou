/** The open-model client against a local server that speaks the same API (no model needed). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { askedText, LateLocalLlm, MockLlm, pickLlm } from "../src/lib/llm.ts";
import type { ChatMessage } from "../src/lib/protocol.ts";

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
