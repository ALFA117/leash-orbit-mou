/**
 * Attacks on the gateway and the demo server over raw sockets, where a browser or fetch would refuse to
 * send the bytes. Every key is a stand-in that counts its calls, so "held" means the count stayed at zero.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import WebSocket, { WebSocketServer } from "ws";
import { Pepe, type AskResult } from "../src/agent/pepe.ts";
import { acceptPayments, createDemo, type DemoProvider } from "../src/demo/app.ts";
import { createGateway, MAX_WAITING, type Pay } from "../src/gateway/gateway.ts";
import type { Actors } from "../src/lib/actors.ts";
import { type ChannelState, CommitmentSigner } from "../src/lib/channel.ts";
import type { Deployment } from "../src/lib/config.ts";
import type { Llm } from "../src/lib/llm.ts";
import { Provider } from "../src/provider/provider.ts";

process.env.LEASH_DATA_DIR = mkdtempSync(join(tmpdir(), "leash-http-attacks-"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const contract = StrKey.encodeContract(Buffer.alloc(32, 7));
const answer: AskResult = { text: "hello", tokens: 1, vouchers: 1, paid: 1_000n, model: "m", finish: "stop" };
const chat = JSON.stringify({ messages: [{ role: "user", content: "hi" }] });

const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as AddressInfo).port;
};
const stop = (s: Server) => {
  s.closeAllConnections();
  s.close();
};

/** Sends bytes as they are and returns the status code and everything after the head. 0: closed, or silent for 5 s. */
function raw(port: number, bytes: string): Promise<{ status: number; head: string; body: string }> {
  return new Promise((resolve) => {
    let out = "";
    const s = connect(port, "127.0.0.1", () => s.write(bytes));
    // A server that never answers must fail the test, not hang the run.
    s.setTimeout(5_000, () => s.destroy());
    s.on("data", (d) => (out += String(d)));
    s.on("error", () => {});
    s.on("close", () => {
      const cut = out.indexOf("\r\n\r\n");
      resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(out)?.[1] ?? 0), head: cut < 0 ? out : out.slice(0, cut), body: cut < 0 ? "" : out.slice(cut + 4) });
    });
  });
}

const http = (line: string, headers: Record<string, string>, body = "") =>
  `${line} HTTP/1.1\r\nConnection: close\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("")}${body ? `Content-Length: ${Buffer.byteLength(body)}\r\n` : ""}\r\n${body}`;

/** The demo and the gateway, with keys that only count. */
async function surfaces(run: (s: { demo: number; gateway: number; used: string[] }) => Promise<void>, frozen = false) {
  const used: string[] = [];
  const spend = (what: string) => async () => {
    used.push(what);
    throw new Error("not in this test");
  };
  const a = {
    owner: "owner",
    agent: "agent",
    dep: { channelGuard: contract, pepeAccount: contract, agentRuleId: 1, provider: "GPROV" },
    sb: {
      read: async (_c: string, method: string) => method === "frozen" && frozen,
      async invoke(_c: string, method: string, _args: unknown, signer: unknown) {
        used.push(`${method} by ${String(signer)}`);
        return { hash: "ab".repeat(32) };
      },
    },
  } as unknown as Actors;
  const pepe = { checkAnnounced: () => {}, current: () => undefined, expectedPrice: () => 1n, expectedInputCost: () => 0n, ensureChannel: spend("open"), reclaim: spend("reclaim") } as unknown as Pepe;
  const providers = [{ id: "a", label: "Provider A", path: "/", p: { address: contract, llm: { name: "mock" }, close: spend("close") } }] as unknown as DemoProvider[];
  const d = createDemo({ a, pepe, providers, port: 0, host: "127.0.0.1", attacks: [{ id: "x", title: "X", who: "agent", run: spend("attack") }], controls: [] });
  const pay: Pay = async () => {
    used.push("pay");
    return answer;
  };
  const g = createGateway({ pay });
  const [demo, gateway] = [await listen(d.http), await listen(g)];
  try {
    await run({ demo, gateway, used });
  } finally {
    stop(d.http);
    stop(g);
  }
}

test("rebinding names, port tricks and forged proxy headers never pass for this machine", { timeout: 20_000 }, async () => {
  await surfaces(async ({ demo, gateway, used }) => {
    for (const [port, line, extra, body] of [
      [demo, "POST /api/freeze?on=1", {}, ""],
      [gateway, "POST /v1/chat/completions", { "Content-Type": "application/json" }, chat],
    ] as const) {
      const hosts = ["localhost.", "127.1", "2130706433", "0x7f000001", "0177.0.0.1", "0.0.0.0", "[::ffff:127.0.0.1]", "evil.example", "user@localhost", "localhost%00", "loc\u0430lhost"].map((h) => `${h}:${port}`);
      hosts.push("", "localhost", "localhost:80", `localhost:0${port}`, `localhost:${port}@evil.example`, `localhost:${port}.evil.example`, `localhost:${port},evil.example`);
      for (const Host of hosts) assert.equal((await raw(port, http(line, { Host, ...extra }, body))).status, 403, `${port === demo ? "demo" : "gateway"} Host ${JSON.stringify(Host)}`);
      const me = `localhost:${port}`;
      for (const h of ["X-Forwarded-Host", "X-Original-Host", "Forwarded", "X-Forwarded-For", "X-Real-IP"]) {
        assert.equal((await raw(port, http(line, { Host: `evil.example:${port}`, [h]: h === "Forwarded" ? `host=${me}` : me, ...extra }, body))).status, 403, h);
      }
      for (const Origin of ["null", "", "http://evil.example", `https://${me}`, `http://${me}/`, `http://${me}.evil.example`, `http://127.0.0.1:${port}`, `http://localhost:1`]) {
        assert.equal((await raw(port, http(line, { Host: me, Origin, ...extra }, body))).status, 403, `Origin ${JSON.stringify(Origin)}`);
      }
      for (const site of ["cross-site", "same-site", "", "same-origin, cross-site"]) {
        assert.equal((await raw(port, http(line, { Host: me, "Sec-Fetch-Site": site, ...extra }, body))).status, 403, `Sec-Fetch-Site ${JSON.stringify(site)}`);
      }
      // HTTP/1.0 needs no Host at all: still not us.
      assert.equal((await raw(port, `${line} HTTP/1.0\r\n\r\n`)).status, 403);
      const two = http(line, { Host: me, Origin: `http://${me}`, ...extra }, body).replace("\r\n\r\n", "\r\nOrigin: http://evil.example\r\n\r\n");
      assert.equal((await raw(port, two)).status, 403, "a good Origin, then a bad one");
    }
    assert.deepEqual(used, [], "no key was used");
  });
});

test("a CORS preflight never gets a yes, and every body type a web form can send is refused by the gateway", { timeout: 10_000 }, async () => {
  await surfaces(async ({ demo, gateway, used }) => {
    for (const [port, path] of [[demo, "/api/ask"], [gateway, "/v1/chat/completions"]] as const) {
      for (const Origin of ["http://evil.example", `http://localhost:${port}`]) {
        const r = await raw(port, http(`OPTIONS ${path}`, { Host: `localhost:${port}`, Origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" }));
        assert.ok(r.status >= 400, String(r.status));
        assert.doesNotMatch(r.head, /access-control-allow/i);
      }
    }
    // Even with no Origin and no Sec-Fetch-Site, as a very old browser would send it.
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "text/plain; application/json", "application/jsonp", ""]) {
      assert.equal((await raw(gateway, http("POST /v1/chat/completions", { Host: `localhost:${gateway}`, "Content-Type": type }, chat))).status, 415, type);
    }
    assert.deepEqual(used, []);
  });
});

test("ambiguous framing: no second request is ever smuggled behind the first", { timeout: 10_000 }, async () => {
  await surfaces(async ({ demo, used }) => {
    const hidden = `POST /api/freeze?on=1 HTTP/1.1\r\nHost: localhost:${demo}\r\n\r\n`;
    const post = `POST /api/attack/none HTTP/1.1\r\nHost: localhost:${demo}\r\n`;
    for (const [name, bytes] of Object.entries({
      "Content-Length and chunked": `${post}Content-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n${hidden}`,
      "unknown Transfer-Encoding": `${post}Transfer-Encoding: xchunked\r\n\r\n${hidden}`,
      "two Content-Lengths": `${post}Content-Length: 0\r\nContent-Length: ${hidden.length}\r\n\r\n${hidden}`,
      "space before the colon": `POST /api/attack/none HTTP/1.1\r\nHost : localhost:${demo}\r\n\r\n${hidden}`,
    })) {
      const r = await raw(demo, bytes);
      // Node answers the first request before it finds the unknown Transfer-Encoding, then drops the socket.
      assert.equal(r.status, name === "unknown Transfer-Encoding" ? 404 : 400, name);
      assert.doesNotMatch(r.body, /"ok"|HTTP\/1\.1 200/, name);
    }
    assert.deepEqual(used, []);
  });
});

test("no path reaches a file outside the fixed list, and only POST reaches a key", { timeout: 20_000 }, async () => {
  await surfaces(async ({ demo, gateway, used }) => {
    const get = (port: number, line: string) => raw(port, http(line, { Host: `localhost:${port}` }));
    for (const p of ["/../.env.testnet", "/..%2f.env.testnet", "/%2e%2e/.env.testnet", "/vendor/../../.env.testnet", "/vendor/..%5c..%5c.env.testnet", "/.env.testnet", "/index.html%00.js", "/%", "/%ff", "/constructor", "/__proto__", "/deployments/testnet.json"]) {
      for (const port of [demo, gateway]) {
        const r = await get(port, `GET ${p}`);
        assert.equal(r.status, 404, p);
        assert.doesNotMatch(r.body, /SECRET|HEX=/, p);
      }
    }
    for (const m of ["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE"]) {
      for (const p of ["/api/ask?prompt=x", "/api/reclaim", "/api/freeze?on=1", "/api/limit?usdc=9", "/api/close", "/api/attack/x"]) {
        assert.match(String((await get(demo, `${m} ${p}`)).status), /^40[45]$/, `${m} ${p}`);
      }
      assert.equal((await get(gateway, `${m} /v1/chat/completions`)).status, 404, m);
    }
    // TRACE must not echo the request (cookies, keys) back.
    assert.doesNotMatch((await raw(demo, http("TRACE /", { Host: `localhost:${demo}`, "X-Secret": "tell-nobody" }))).body, /tell-nobody/);
    // A CR LF in a query is not a header.
    assert.doesNotMatch((await get(gateway, "GET /leash?a=%0d%0aSet-Cookie:%20x=1")).head, /set-cookie/i);
    assert.deepEqual(used, []);
  });
});

test("hostile gateway bodies: a clear 4xx, no stack trace, and nothing is paid", { timeout: 20_000 }, async () => {
  await surfaces(async ({ gateway, used }) => {
    const m = '"messages":[{"role":"user","content":"x"}]';
    const bodies = ["", "{", "[]", "1", "null", '"x"', `\ufeff{${m}}`, '{"messages":{"length":1}}', `{"__proto__":{${m}}}`, '{"messages":[{"role":"__proto__","content":"x"}]}', '{"messages":[{"role":"user","content":{"toString":1}}]}', '{"messages":[{"role":{"toString":1},"content":"x"}]}'];
    bodies.push(...["1e400", '"5"', "0", "-1", "1.5", "9007199254740993", "[5]", "{}"].map((max) => `{${m},"max_tokens":${max}}`));
    bodies.push(...['"n":"1"', '"n":2', '"tools":[1]', '"stop":"x"', '"response_format":{"type":"json_object"}'].map((x) => `{${m},${x}}`));
    bodies.push(`{"messages":${"[".repeat(100_000)}${"]".repeat(100_000)}}`);
    for (const b of bodies) {
      const r = await raw(gateway, http("POST /v1/chat/completions", { Host: `localhost:${gateway}`, "Content-Type": "application/json" }, b));
      assert.equal(r.status, 400, b.slice(0, 80));
      assert.doesNotMatch(r.body, /\bat .*:\d+:\d+|node_modules|\/src\//, b.slice(0, 80));
    }
    const big = JSON.stringify({ messages: [{ role: "user", content: "x".repeat(1_100_000) }] });
    assert.equal((await raw(gateway, http("POST /v1/chat/completions", { Host: `localhost:${gateway}`, "Content-Type": "application/json" }, big))).status, 413);
    assert.deepEqual(used, []);
  });
});

test("half-sent bodies do not take places in the gateway's waiting line", { timeout: 10_000 }, async () => {
  await surfaces(async ({ gateway, used }) => {
    const slow = Array.from({ length: 40 }, () => {
      const s = connect(gateway, "127.0.0.1", () => s.write(`POST /v1/chat/completions HTTP/1.1\r\nHost: localhost:${gateway}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"mess`));
      s.on("error", () => {});
      return s;
    });
    await Promise.all(slow.map((s) => new Promise((r) => s.once("connect", r))));
    const r = await fetch(`http://127.0.0.1:${gateway}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: chat, signal: AbortSignal.timeout(5_000) });
    assert.equal(r.status, 200);
    assert.deepEqual(used, ["pay"]);
    for (const s of slow) s.destroy();
  });
});

test("a request line that is not a valid address gets an answer, and both servers stay up", { timeout: 20_000 }, async () => {
  await surfaces(async ({ demo, gateway, used }) => {
    for (const [port, status] of [[demo, 400], [gateway, 404]] as const) {
      for (const p of ["//", "///", "http://", "//[", "//a:b"]) {
        assert.equal((await raw(port, http(`GET ${p}`, { Host: "evil.example", Origin: "http://evil.example" }))).status, 403, p);
        // What a link or a redirect from any page sends: this machine's Host and no Origin.
        assert.equal((await raw(port, http(`GET ${p}`, { Host: `localhost:${port}` }))).status, status, p);
      }
    }
    assert.equal((await raw(demo, http("GET /", { Host: `localhost:${demo}` }))).status, 200);
    assert.deepEqual(used, []);
  });
});

test("a WebSocket to // reaches the first provider, like any unknown path, and the demo stays up", { timeout: 10_000 }, async () => {
  const handled: string[] = [];
  const one = (id: string, path: string) => ({ id, label: id, path, p: { handle: (ws: WebSocket) => { handled.push(id); ws.close(); } } });
  const providers = [one("a", "/"), one("b", "/b")] as unknown as DemoProvider[];
  const d = createDemo({ a: {} as Actors, pepe: {} as Pepe, providers, port: 0, host: "127.0.0.1", attacks: [], controls: [] });
  const wss = acceptPayments(d, providers);
  const port = await listen(d.http);
  const open = (path: string, origin?: string) =>
    new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { origin, handshakeTimeout: 5_000 });
      const late = setTimeout(() => {
        resolve("silent");
        ws.terminate();
      }, 5_000);
      ws.on("close", () => {
        clearTimeout(late);
        resolve("closed");
      });
      ws.on("error", (e) => resolve(e.message));
    });
  try {
    for (const path of ["//", "/b", "/none"]) assert.equal(await open(path), "closed", path);
    assert.deepEqual(handled, ["a", "b", "a"]);
    assert.match(await open("//", "http://evil.example"), /401/);
    assert.equal(handled.length, 3);
  } finally {
    wss.close();
    stop(d.http);
  }
});

test("a listed file that is missing on disk is a 404, and the demo stays up", { timeout: 10_000 }, async () => {
  const real = fs.readFileSync;
  fs.readFileSync = ((path: string, ...rest: []) => {
    if (/demo\.mp4$|index\.html$/.test(String(path))) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    return real(path, ...rest);
  }) as typeof real;
  syncBuiltinESMExports();
  try {
    await surfaces(async ({ demo }) => {
      for (const p of ["/demo.mp4", "/"]) {
        const r = await raw(demo, http(`GET ${p}`, { Host: `localhost:${demo}` }));
        assert.equal(r.status, 404, p);
        assert.doesNotMatch(r.body, /ENOENT|"\//, "no local path in the answer");
      }
      assert.equal((await raw(demo, http("GET /icon.svg", { Host: `localhost:${demo}` }))).status, 200);
    });
  } finally {
    fs.readFileSync = real;
    syncBuiltinESMExports();
  }
});

test("a misspelt freeze, limit, key or provider is a 400 and signs nothing", { timeout: 20_000 }, async () => {
  await surfaces(async ({ demo, used }) => {
    const post = (path: string) => raw(demo, http(`POST ${path}`, { Host: `localhost:${demo}` }));
    const bad = ["", "?on=", "?on=true", "?on=yes", "?on=01", "?on=2", "?on=0&as=Agent", "?on=0&as=", "?on=1&as=pepe", "?on=1&as=agent"].map((q) => `/api/freeze${q}`);
    for (const usdc of ["", "&usdc=", "&usdc=%20", "&usdc=0.00000001", "&usdc=1e-9", "&usdc=0x10", "&usdc=-1", "&usdc=NaN", "&usdc=1,5", "&usdc=101"]) bad.push(`/api/limit?scope=a${usdc}`, `/api/limit?as=owner${usdc}`);
    bad.push("/api/limit?usdc=0", "/api/limit?usdc=9&as=Agent", "/api/limit?usdc=9&scope=", "/api/limit?usdc=9&scope=A", "/api/reclaim?p=zz", "/api/reclaim?p=", "/api/ask?prompt=hi&p=A");
    for (const path of bad) assert.equal((await post(path)).status, 400, path);
    assert.match((await post("/api/close?p=B")).body, /unknown provider/);
    assert.equal((await raw(demo, http("GET /api/state?p=B", { Host: `localhost:${demo}` }))).status, 400);
    assert.deepEqual(used, [], "nothing was signed");
    // The exact values still work, each with the key it names.
    for (const path of ["/api/freeze?on=0", "/api/freeze?on=0&as=agent", "/api/limit?usdc=0.5&as=owner", "/api/limit?usdc=0&scope=a", "/api/limit?usdc=5&as=agent"]) assert.match((await post(path)).body, /"ok":true/, path);
    assert.deepEqual(used, ["set_frozen by owner", "set_frozen by agent", "set_daily_limit by owner", "set_provider_limit by owner", "set_daily_limit by agent"]);
  }, true);
});

test("a line separator in the model's text reaches the page like any other letter", { timeout: 10_000 }, async () => {
  const text = "one\u2028two\u2029three";
  const pepe = {
    checkAnnounced: () => {}, current: () => undefined, expectedPrice: () => 1n, expectedInputCost: () => 0n, ensureChannel: async () => ({ channel: "C" }),
    ask: async (_u: string, _c: unknown, _p: unknown, _m: number, ev: { onText(t: string): void }) => {
      ev.onText(text);
      return { ...answer, text };
    },
  } as unknown as Pepe;
  const providers = [{ id: "a", label: "Provider A", path: "/", p: { address: contract } }] as unknown as DemoProvider[];
  const d = createDemo({ a: { dep: {} } as unknown as Actors, pepe, providers, port: 0, host: "127.0.0.1", attacks: [], controls: [] });
  const port = await listen(d.http);
  try {
    // The page's own reader, from web/index.html.
    const src = readFileSync(join(import.meta.dirname, "..", "web", "index.html"), "utf8").match(/async function postStream\([\s\S]*?\n}\n/)?.[0];
    const postStream = new Function(`${src}; return postStream;`)() as (url: string, on: object) => Promise<void>;
    const seen: string[] = [];
    await postStream(`http://127.0.0.1:${port}/api/ask?prompt=hi`, { text: (t: string) => seen.push(t), done: (r: AskResult) => seen.push(r.text) });
    assert.deepEqual(seen, [text, text]);
  } finally {
    stop(d.http);
  }
});

test("apps that hang up while they wait give their place back at once, and the rest are served in order", { timeout: 15_000 }, async () => {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const paid: string[] = [];
  const g = createGateway({ pay: async (messages) => {
    paid.push(messages[0]!.content);
    await held;
    return answer;
  } });
  const port = await listen(g);
  const post = (content: string, signal: AbortSignal = AbortSignal.timeout(10_000)) =>
    fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content }] }), signal }).then((r) => r.status, () => 0);
  try {
    const first = post("first");
    while (!paid.length) await sleep(5);
    const app = new AbortController();
    const quitters = Array.from({ length: MAX_WAITING - 1 }, (_, i) => post(`quitter ${i}`, app.signal));
    await sleep(200);
    assert.equal(await post("too many"), 429, "the line is full");
    app.abort();
    await Promise.all(quitters);
    await sleep(200);
    const later: Promise<number>[] = [];
    for (let i = 0; i < MAX_WAITING - 1; i++) {
      later.push(post(`later ${i}`));
      await sleep(20);
    }
    assert.equal(await post("too many again"), 429, "the line is full again, not longer than before");
    release();
    assert.deepEqual(await Promise.all([first, ...later]), Array(MAX_WAITING).fill(200));
    assert.deepEqual(paid, ["first", ...later.map((_, i) => `later ${i}`)], "in order, and nothing for those who left");
  } finally {
    stop(g);
  }
});

test("the demo page closed mid-answer stops the vouchers (real Pepe, real provider)", { timeout: 15_000 }, async () => {
  const key = Keypair.random();
  const signer = CommitmentSigner.random();
  const channel = StrKey.encodeContract(Buffer.from(key.rawPublicKey()));
  const dep = { usdc: "USDC", provider: key.publicKey(), rpcUrl: "https://rpc.invalid", networkPassphrase: Networks.TESTNET, channelWasmHash: "code", channelGuard: contract } as unknown as Deployment;
  const state = { channel, to: key.publicKey(), token: "USDC", commitmentKey: signer.publicHex, deposited: 5_000_000n, withdrawn: 0n, balance: 5_000_000n, refundWaitingPeriod: 12, wasmHash: "code" } as unknown as ChannelState;
  const llm: Llm = {
    name: "endless",
    async stream(_p, max, onChunk, signal) {
      let n = 0;
      for (; n < max && !signal.aborted; n++) {
        await onChunk({ text: "abcde" });
        await sleep(1);
      }
      return { outputTokens: n, model: "endless", finish: "length" };
    },
  };
  const provider = new Provider(dep, key, {}, llm, async () => state);
  const a = { dep, sb: { passphrase: Networks.TESTNET }, commitment: signer } as unknown as Actors;
  const pepe = new Pepe(a);
  pepe.book.put({ channel, provider: key.publicKey(), commitmentPublicHex: signer.publicHex, signed: "0", status: "open", openTx: "t", createdAt: Date.now() });
  pepe.ensureChannel = async () => pepe.current()!;
  // The demo dials its own port, which this test does not know in advance: send Pepe to the provider's socket.
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  wss.on("connection", (ws) => provider.handle(ws));
  const ask = pepe.ask.bind(pepe);
  pepe.ask = (_url, ...rest) => ask(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, ...rest);
  const d = createDemo({ a, pepe, providers: [{ id: "a", label: "Provider A", path: "/", p: provider }], port: 0, host: "127.0.0.1", attacks: [], controls: [] });
  const port = await listen(d.http);
  try {
    const page = new AbortController();
    const r = await fetch(`http://127.0.0.1:${port}/api/ask?prompt=hi&max=1500`, { method: "POST", signal: page.signal });
    const reader = r.body!.getReader();
    while (d.stats.vouchersSigned < 5) await reader.read();
    page.abort();
    await sleep(300);
    const paid = provider.bestVoucher(channel)!.amount;
    await sleep(300);
    assert.equal(provider.bestVoucher(channel)!.amount, paid, "nothing more is signed");
    assert.ok(paid < 1_500_000n / 2n, `stopped early, paid ${paid}`);
    // The server is free again: the next question is served.
    const next = await (await fetch(`http://127.0.0.1:${port}/api/ask?prompt=hi&max=3`, { method: "POST", signal: AbortSignal.timeout(5_000) })).text();
    assert.match(next, /event: done/);
  } finally {
    stop(d.http);
    for (const c of wss.clients) c.terminate();
    wss.close();
  }
});
