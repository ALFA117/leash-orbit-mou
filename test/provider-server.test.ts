/** The standalone provider's server against floods: oversized messages, too many sockets, one address opening too often. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import WebSocket from "ws";
import type { Deployment } from "../src/lib/config.ts";
import type { Llm } from "../src/lib/llm.ts";
import { createProviderServer, MAX_MESSAGE_BYTES, type ProviderServerOptions, RateLimit } from "../src/provider/listen.ts";
import { Provider } from "../src/provider/provider.ts";

process.env.LEASH_DATA_DIR = mkdtempSync(join(tmpdir(), "leash-provider-server-"));

const silent: Llm = { name: "test", stream: async () => ({ outputTokens: 0, model: "test" }) };

async function start(o: ProviderServerOptions = {}) {
  const dep = { usdc: "USDC", provider: "other", rpcUrl: "https://rpc.invalid", networkPassphrase: Networks.TESTNET, channelWasmHash: "code" } as unknown as Deployment;
  const provider = new Provider(dep, Keypair.random(), {}, silent, async () => Promise.reject(new Error("no RPC in this test")));
  const server: Server = createProviderServer(provider, o);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const sockets: WebSocket[] = [];
  /** Opens a socket; resolves with "open", or with the HTTP status that refused it. */
  const open = () =>
    new Promise<{ ws: WebSocket; status: number | "open" }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      sockets.push(ws);
      ws.once("open", () => resolve({ ws, status: "open" }));
      ws.once("unexpected-response", (_req, res) => resolve({ ws, status: res.statusCode ?? 0 }));
      ws.once("error", () => {});
    });
  const stop = async () => {
    for (const s of sockets) s.terminate();
    await new Promise((r) => server.close(r));
  };
  return { port, open, stop };
}

test("a 1 MiB WebSocket message closes the socket with code 1009", async () => {
  const s = await start();
  try {
    const { ws, status } = await s.open();
    assert.equal(status, "open");
    const closed = new Promise<number>((r) => ws.once("close", (code) => r(code)));
    ws.send("x".repeat(1024 * 1024));
    assert.equal(await closed, 1009);
    assert.equal(MAX_MESSAGE_BYTES, 64 * 1024);
  } finally {
    await s.stop();
  }
});

test("a message under the limit is still read", async () => {
  const s = await start();
  try {
    const { ws } = await s.open();
    const reply = new Promise<string>((r) => ws.once("message", (m) => r(String(m))));
    ws.send(JSON.stringify({ type: "open", channel: "nope", prompt: "x".repeat(19_000), maxTokens: 5 }));
    assert.match(await reply, /not a contract address/);
  } finally {
    await s.stop();
  }
});

test("past the socket cap, new sockets get 503", async () => {
  const s = await start({ maxSockets: 2 });
  try {
    assert.equal((await s.open()).status, "open");
    assert.equal((await s.open()).status, "open");
    assert.equal((await s.open()).status, 503);
  } finally {
    await s.stop();
  }
});

test("one address opening too many sockets in a minute gets 429", async () => {
  const s = await start({ opensPerMinute: 3 });
  try {
    for (let i = 0; i < 3; i++) {
      const { ws, status } = await s.open();
      assert.equal(status, "open");
      ws.close();
    }
    assert.equal((await s.open()).status, 429);
  } finally {
    await s.stop();
  }
});

test("the rate limit forgets an address after its window", () => {
  const r = new RateLimit(2, 60_000);
  assert.equal(r.allow("a", 0), true);
  assert.equal(r.allow("a", 1_000), true);
  assert.equal(r.allow("a", 2_000), false);
  assert.equal(r.allow("b", 2_000), true);
  assert.equal(r.allow("a", 61_001), true);
});

test("the local routes answer only this machine's own page or tools", async () => {
  const s = await start();
  try {
    const ok = await fetch(`http://127.0.0.1:${s.port}/channels`);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), []);
    const cross = await fetch(`http://127.0.0.1:${s.port}/channels`, { headers: { origin: "https://evil.example" } });
    assert.equal(cross.status, 403);
  } finally {
    await s.stop();
  }
});
