/**
 * The command-line entry points: `pnpm agent` and `pnpm attacks` check that the provider answers
 * before they touch a channel, and known errors print one named line. No network: every server
 * here listens on 127.0.0.1, and a closed port is one this test opened and closed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer, type Server } from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { StrKey } from "@stellar/stellar-sdk";
import { WebSocketServer } from "ws";
import { runAgent } from "../src/agent/agent-run.ts";
import { checkProvider, describeError, ProviderDownError, ProviderRefusedError, ProviderUrlError, portFromEnv, providerUrl, runCli } from "../src/lib/cli.ts";
import { ROOT } from "../src/lib/config.ts";
import { SorobanError } from "../src/lib/soroban.ts";

const GUARD = StrKey.encodeContract(Buffer.alloc(32, 1));
const DOWN_LINE = /^no provider at ws:\/\/127\.0\.0\.1:\d+; is \.\/scripts\/run\.sh running\? if you changed PORT, set PROVIDER_URL/;

/** A port nothing listens on: opened by this process, then closed. */
async function closedPort(): Promise<number> {
  const s = createTcpServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function listen(s: Server | ReturnType<typeof createHttpServer>): Promise<number> {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as AddressInfo).port;
}

test("PROVIDER_URL defaults to the demo's PORT", () => {
  assert.equal(providerUrl({}), "ws://localhost:8787");
  assert.equal(providerUrl({ PORT: "8960" }), "ws://localhost:8960");
  assert.equal(providerUrl({ PORT: "8960", PROVIDER_URL: "ws://example.test:1" }), "ws://example.test:1");
  assert.equal(providerUrl({ PROVIDER_URL: "" }), "ws://localhost:8787");
});

test("checkProvider: a closed port fails fast with the one-line hint", async () => {
  const url = `ws://127.0.0.1:${await closedPort()}`;
  const t0 = performance.now();
  await assert.rejects(checkProvider(url), (e: unknown) => {
    assert.ok(e instanceof ProviderDownError);
    assert.match(e.message, DOWN_LINE);
    assert.match(e.message, /ECONNREFUSED/);
    return true;
  });
  assert.ok(performance.now() - t0 < 2_000, "it does not wait for the timeout");
});

test("checkProvider: a PROVIDER_URL with no ws:// is named as a bad URL, not as a missing provider", async () => {
  await assert.rejects(checkProvider("localhost:8903"), (e: unknown) => {
    assert.ok(e instanceof ProviderUrlError);
    assert.match(e.message, /^PROVIDER_URL is not a ws:\/\/ or wss:\/\/ URL: localhost:8903 \(/);
    assert.doesNotMatch(e.message, /run\.sh/);
    return true;
  });
  const lines: string[] = [];
  await runCli("agent", () => checkProvider("localhost:8903"), { io: { error: (l) => lines.push(l), exit: () => {}, verbose: false } });
  assert.equal(lines.length, 1, "no VERBOSE hint for a bad URL");
  assert.match(lines[0] ?? "", /^agent: PROVIDER_URL is not a ws:\/\/ or wss:\/\/ URL: localhost:8903/);
});

test("checkProvider: a provider that answers passes, and is sent no message", async () => {
  const http = createHttpServer();
  const wss = new WebSocketServer({ server: http });
  const got: string[] = [];
  let connections = 0;
  wss.on("connection", (ws) => {
    connections++;
    ws.on("message", (m) => got.push(String(m)));
  });
  const port = await listen(http);
  try {
    await checkProvider(`ws://127.0.0.1:${port}`);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(connections, 1);
    assert.deepEqual(got, []);
  } finally {
    for (const c of wss.clients) c.terminate();
    wss.close();
    await new Promise<void>((r) => http.close(() => r()));
  }
});

test("checkProvider: a server that refuses the upgrade is named, not called absent", async () => {
  const http = createHttpServer((_req, res) => res.writeHead(404).end());
  http.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n"));
  const port = await listen(http);
  try {
    await assert.rejects(checkProvider(`ws://127.0.0.1:${port}`), (e: unknown) => {
      assert.ok(e instanceof ProviderRefusedError);
      assert.match(e.message, /refused the connection: HTTP 503/);
      return true;
    });
  } finally {
    http.closeAllConnections();
    await new Promise<void>((r) => http.close(() => r()));
  }
});

test("checkProvider: a port that accepts but never answers times out", async () => {
  const sockets: import("node:net").Socket[] = [];
  const tcp = createTcpServer((s) => sockets.push(s));
  const port = await listen(tcp);
  try {
    const t0 = performance.now();
    await assert.rejects(checkProvider(`ws://127.0.0.1:${port}`, 200), (e: unknown) => {
      assert.ok(e instanceof ProviderDownError);
      assert.match(e.message, DOWN_LINE);
      return true;
    });
    assert.ok(performance.now() - t0 < 2_000);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => tcp.close(() => r()));
  }
});

test("runAgent: with no provider, Pepe is never built and no channel call is made", async () => {
  const url = `ws://127.0.0.1:${await closedPort()}`;
  const calls: string[] = [];
  await assert.rejects(
    runAgent({
      url,
      prompt: "hi",
      maxTokens: 10,
      deposit: 5_000_000n,
      pepe: () => {
        calls.push("pepe");
        return {
          maxPricePerToken: 1000n,
          checkAnnounced: () => {},
          expectedPrice: () => 1000n,
          expectedInputCost: () => 0n,
          ensureChannel: async () => {
            calls.push("ensureChannel");
            throw new Error("must not be called");
          },
          ask: async () => {
            calls.push("ask");
            throw new Error("must not be called");
          },
        };
      },
      log: () => {},
      write: () => {},
    }),
    ProviderDownError,
  );
  assert.deepEqual(calls, []);
});

test("runAgent: the check comes before the channel, and the answer after", async () => {
  const calls: string[] = [];
  const r = await runAgent({
    url: "ws://provider.test",
    prompt: "hi",
    maxTokens: 10,
    deposit: 5_000_000n,
    check: async (u) => {
      calls.push(`check ${u}`);
      return undefined;
    },
    pepe: () => {
      calls.push("pepe");
      return {
        maxPricePerToken: 1000n,
        checkAnnounced: () => {},
        expectedPrice: () => 1000n,
        expectedInputCost: () => 7n,
        ensureChannel: async (deposit, _provider, _log, atLeast) => {
          calls.push(`ensureChannel ${deposit} with at least ${atLeast} left`);
          return { channel: "C1" } as never;
        },
        ask: async (u, c) => {
          calls.push(`ask ${u} ${c.channel}`);
          return { text: "ok", tokens: 1, vouchers: 1, paid: 1000n, model: "mock", finish: "stop" };
        },
      };
    },
    log: () => {},
    write: () => {},
  });
  assert.equal(r.text, "ok");
  assert.deepEqual(calls, ["check ws://provider.test", "pepe", "ensureChannel 5000000 with at least 10007 left", "ask ws://provider.test C1"]);
});

test("describeError: channel-guard's refusal is named as in the attack harness", () => {
  const frozen = new SorobanError("HostError: Error(Auth, InvalidAction)\n\nEvent log (newest first):\n  0: ...", undefined, [{ contract: GUARD, code: 4114 }]);
  assert.equal(describeError(frozen, GUARD), "refused: channel-guard #4114 Frozen");
  const net = new SorobanError("transaction failed", undefined, [], [], "txBadSeq");
  assert.match(describeError(net, GUARD), /^refused: Stellar network: txBadSeq: /);
  const refused = Object.assign(new AggregateError([Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" })], ""), { code: "ECONNREFUSED" });
  assert.equal(describeError(refused), "ECONNREFUSED");
  // fetch (the Stellar RPC client) keeps the real reason in `cause`, sometimes inside an AggregateError.
  const econn = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" });
  assert.equal(describeError(new TypeError("fetch failed", { cause: econn })), "fetch failed (ECONNREFUSED)");
  assert.equal(describeError(new TypeError("fetch failed", { cause: new AggregateError([econn], "") })), "fetch failed (ECONNREFUSED)");
  const notFound = Object.assign(new Error("getaddrinfo ENOTFOUND rpc.invalid"), { code: "ENOTFOUND" });
  assert.equal(describeError(new TypeError("fetch failed", { cause: notFound })), "fetch failed (ENOTFOUND)");
  // The Stellar SDK's client (feaxios) drops the cause: the line names the server instead, origin only.
  const axios = Object.assign(new Error("fetch failed"), { isAxiosError: true, config: { url: "https://rpc.example.test/key-in-path?k=1" } });
  assert.equal(describeError(axios), "fetch failed: could not reach https://rpc.example.test");
  assert.equal(describeError(Object.assign(new Error("Request failed with status code 503"), { isAxiosError: true, response: {}, config: { url: "https://rpc.example.test" } })), "Request failed with status code 503");
  assert.equal(describeError(new Error("Missing AGENT_SECRET_HEX: run scripts/deploy-testnet.sh\nmore")), "Missing AGENT_SECRET_HEX: run scripts/deploy-testnet.sh");
});

test("runCli: one named line and exit 1; VERBOSE=1 adds the stack", async () => {
  const frozen = new SorobanError("HostError: Error(Auth, InvalidAction)", undefined, [{ contract: GUARD, code: 4114 }]);
  const run = async (verbose: boolean) => {
    const lines: string[] = [];
    let code: number | undefined;
    await runCli(
      "agent",
      async () => {
        throw frozen;
      },
      { guard: () => GUARD, io: { error: (l) => lines.push(l), exit: (c) => (code = c), verbose } },
    );
    return { lines, code };
  };
  const quiet = await run(false);
  assert.equal(quiet.code, 1);
  assert.deepEqual(quiet.lines, ["agent: refused: channel-guard #4114 Frozen", "(VERBOSE=1 shows the full error)"]);
  const loud = await run(true);
  assert.equal(loud.code, 1);
  assert.equal(loud.lines[0], "agent: refused: channel-guard #4114 Frozen");
  assert.match(loud.lines[1] ?? "", /HostError: Error\(Auth, InvalidAction\)\n\s+at /);

  // A body that returns nothing ends on its own; a number is the exit code.
  const exits: number[] = [];
  const io = { error: () => {}, exit: (c: number) => exits.push(c), verbose: false };
  await runCli("x", async () => {}, { io });
  await runCli("x", async () => 3, { io });
  assert.deepEqual(exits, [3]);
});

/** Runs an entry point with no keys and an unknown network: if it read keys or a deployment, it would fail differently. */
function runEntry(script: string, env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string; ms: number }> {
  const t0 = performance.now();
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--import", "tsx", join(ROOT, script), "hello"],
      { cwd: ROOT, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LEASH_NETWORK: "cli-test-none", ...env }, timeout: 30_000 },
      (err, stdout, stderr) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr, ms: performance.now() - t0 }),
    );
  });
}

for (const [script, name] of [
  ["src/agent/cli.ts", "agent"],
  ["src/demo/attacks-cli.ts", "attacks"],
] as const) {
  test(`${script}: no provider exits 1 with one line, before reading keys or the deployment`, async () => {
    const port = await closedPort();
    const r = await runEntry(script, { PROVIDER_URL: `ws://127.0.0.1:${port}` });
    assert.equal(r.code, 1, r.stderr);
    assert.equal(r.stdout, "");
    const lines = r.stderr.split("\n").filter(Boolean);
    assert.equal(lines.length, 1, r.stderr);
    assert.match(lines[0]!, new RegExp(`^${name}: ${DOWN_LINE.source.slice(1)}`));
    assert.doesNotMatch(r.stderr, /cli-test-none|ENOENT|\n\s+at /);
  });
}

test("src/agent/cli.ts: a bad MAX_TOKENS or DEPOSIT_USDC exits 1 with one named line, before the provider is contacted", async () => {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  let connections = 0;
  wss.on("connection", () => connections++);
  await new Promise((r) => wss.once("listening", r));
  try {
    const PROVIDER_URL = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
    for (const [name, value, line] of [
      ["MAX_TOKENS", "abc", 'agent: MAX_TOKENS "abc" must be a whole number of tokens, at least 1'],
      ["MAX_TOKENS", "0", 'agent: MAX_TOKENS "0" must be a whole number of tokens, at least 1'],
      ["DEPOSIT_USDC", "abc", 'agent: DEPOSIT_USDC "abc" must be an amount of USDC above zero, with at most 7 decimals (0.5)'],
    ] as const) {
      const r = await runEntry("src/agent/cli.ts", { PROVIDER_URL, [name]: value });
      assert.equal(r.code, 1, r.stderr);
      assert.equal(r.stdout, "");
      assert.deepEqual(r.stderr.split("\n").filter(Boolean), [line, "(VERBOSE=1 shows the full error)"]);
    }
    assert.equal(connections, 0, "stopped before the provider check, so before any channel");
  } finally {
    wss.close();
  }
});

test("src/gateway/cli.ts: a bad DEPOSIT_USDC exits 1 with one named line, not a stack", async () => {
  const r = await runEntry("src/gateway/cli.ts", { DEPOSIT_USDC: "abc", GATEWAY_PORT: "0" });
  assert.equal(r.code, 1, r.stderr);
  assert.equal(r.stdout, "");
  assert.deepEqual(r.stderr.split("\n").filter(Boolean), [
    'gateway: DEPOSIT_USDC "abc" must be an amount of USDC above zero, with at most 7 decimals (0.5)',
    "(VERBOSE=1 shows the full error)",
  ]);
});

test("src/agent/cli.ts: PORT alone moves the default PROVIDER_URL", async () => {
  const port = await closedPort();
  const r = await runEntry("src/agent/cli.ts", { PORT: String(port) });
  assert.equal(r.code, 1, r.stderr);
  assert.match(r.stderr, new RegExp(`^agent: no provider at ws://localhost:${port}; `));
});

test("portFromEnv: unset or empty is the default, and anything that is not a port is named", () => {
  assert.equal(portFromEnv("PORT", 8787, {}), 8787);
  assert.equal(portFromEnv("PORT", 8787, { PORT: " " }), 8787);
  assert.equal(portFromEnv("PORT", 8787, { PORT: "0" }), 0);
  assert.equal(portFromEnv("PORT", 8787, { PORT: "65535" }), 65_535);
  for (const bad of ["abc", "-1", "65536", "87.8", "1e3", "0x10"]) assert.throws(() => portFromEnv("PORT", 8787, { PORT: bad }), new RegExp(`^Error: PORT "${bad.replace(".", "\\.")}" must be a port number`));
});

test("listenOrExit: a port in use exits 1 with one line, also with a WebSocketServer on the same server", async () => {
  const taken = createHttpServer();
  await new Promise<void>((done) => taken.listen(0, "127.0.0.1", done));
  const { port } = taken.address() as AddressInfo;
  const code = `
    import { createServer } from "node:http";
    import { WebSocketServer } from "ws";
    import { listenOrExit } from "./src/lib/cli.ts";
    const http = createServer();
    new WebSocketServer({ server: http });
    listenOrExit("demo", http, ${port}, "127.0.0.1", "PORT", () => console.log("listening"));`;
  try {
    const run = await new Promise<{ code: unknown; stdout: string; stderr: string }>((done) =>
      execFile(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { cwd: ROOT, env: { ...process.env, VERBOSE: "" } }, (e, stdout, stderr) => done({ code: e ? e.code : 0, stdout, stderr })),
    );
    assert.equal(run.code, 1, run.stderr);
    assert.equal(run.stdout, "");
    assert.equal(run.stderr.trim(), `demo: port ${port} is already in use: stop the other process, or set PORT to a free port`);
  } finally {
    taken.close();
  }
});

for (const [script, name] of [
  ["src/provider/server.ts", "provider"],
  ["src/demo/server.ts", "demo"],
] as const) {
  test(`${script}: with no deployment or keys, one named line and exit 1, not a stack`, async () => {
    const r = await runEntry(script, { PORT: "0" });
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, new RegExp(`^${name}: `));
    assert.doesNotMatch(r.stderr, /\n\s+at /);
  });
}
