/** The open-model client against a local server that speaks the same API (no model needed). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { pickLlm } from "../src/lib/llm.ts";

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
