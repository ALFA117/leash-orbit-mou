/** examples/openai-app.ts, run as its own process: what a developer sees when the leash refuses or nothing listens. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PartlyPaidError } from "../src/agent/pepe.ts";
import { createGateway, type GatewayOptions } from "../src/gateway/gateway.ts";
import { ROOT } from "../src/lib/config.ts";

function runExample(baseURL: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME, OPENAI_BASE_URL: baseURL };
  return new Promise((resolve) => {
    execFile(process.execPath, ["--import", "tsx", join(ROOT, "examples/openai-app.ts")], { cwd: ROOT, env, timeout: 60_000 }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as { code?: number }).code ?? -1) : 0, stdout, stderr }),
    );
  });
}

/** Runs the example against the real gateway with a fake Pepe. */
async function against(o: GatewayOptions) {
  const g = createGateway(o);
  await new Promise<void>((r) => g.listen(0, "127.0.0.1", r));
  try {
    return await runExample(`http://127.0.0.1:${(g.address() as AddressInfo).port}/v1`);
  } finally {
    g.closeAllConnections();
    g.close();
  }
}

test("the OpenAI example with no gateway says what to start, exits 1 and prints no stack", async () => {
  const g = createGateway({ pay: async () => { throw new Error("not reached"); } });
  await new Promise<void>((r) => g.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(g.address() as AddressInfo).port}/v1`;
  await new Promise<void>((r) => g.close(() => r()));
  const r = await runExample(url);
  assert.equal(r.code, 1, r.stderr);
  assert.equal(r.stderr, `No gateway at ${url}: run pnpm demo, then pnpm gateway\n`);
  assert.equal(r.stdout, "");
});

test("the OpenAI example names the leash's refusal (402) on one line and exits 1", async () => {
  const r = await against({
    pay: async () => { throw new Error("refused"); },
    describe: () => ({ status: 402, message: "Pepe's leash refused to pay: channel-guard #4114 Frozen" }),
  });
  assert.equal(r.code, 1, r.stderr);
  assert.equal(r.stderr, "The leash refused: channel-guard #4114 Frozen\n");
});

test("the OpenAI example shows an answer that fails halfway as one line, with what was paid", async () => {
  const r = await against({
    pay: async (_m, _max, onText) => {
      onText("Saturn");
      throw new PartlyPaidError(new Error("the provider hung up"), { text: "Saturn", tokens: 2, vouchers: 1, paid: 2_000n, model: "m", finish: "stop" });
    },
  });
  assert.equal(r.code, 1, r.stderr);
  assert.equal(r.stdout, "Saturn");
  assert.match(r.stderr, /^\nThe gateway could not answer: .*the provider hung up \(0\.0002 USDC was already paid for the part that arrived\)\n$/);
});
