/** The workflows and the first-run scripts, checked offline: docs/evidence/testing/infra.md. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const flows = join(root, ".github/workflows");
const workflows = readdirSync(flows).map((name) => ({ name, text: readFileSync(join(flows, name), "utf8") }));

test("every action in the workflows is pinned to a commit, with its version in a comment", () => {
  const uses = workflows.flatMap((w) => [...w.text.matchAll(/^\s*(?:- )?uses: (.+)$/gm)].map((m) => `${w.name}: ${m[1]}`));
  assert.ok(uses.length > 0);
  assert.deepEqual(uses.filter((u) => !/@[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(u)), []);
});

test("every workflow job has a time limit", () => {
  for (const w of workflows) {
    const jobs = w.text.split(/^jobs:\n/m)[1]!.split(/^ {2}(?=[\w-]+:\n)/m).slice(1);
    assert.ok(jobs.length > 0, w.name);
    for (const job of jobs) assert.match(job, /^ {4}timeout-minutes: \d+$/m, `${w.name}: ${job.split(":")[0]}`);
  }
});

/** A copy of the two scripts with stand-ins for pnpm and npx: nothing is installed, deployed or sent. */
function firstRun(script: "run.sh" | "deploy-testnet.sh", pnpm: string) {
  const dir = mkdtempSync(join(tmpdir(), "leash-first-run-"));
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "scripts"));
  cpSync(join(root, "package.json"), join(dir, "package.json"));
  cpSync(join(root, "scripts", script), join(dir, "scripts", script));
  // With keys in place run.sh deploys nothing. Without node_modules, deploy-testnet.sh stops before it does anything.
  for (const f of [".env.testnet", ".env.testnet.vouchers"]) writeFileSync(join(dir, f), "");
  for (const [name, body] of [["pnpm", pnpm], ["npx", 'echo "RAN npx $*"']] as const) {
    writeFileSync(join(dir, "bin", name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, "bin", name), 0o755);
  }
  const PATH = [join(dir, "bin"), dirname(process.execPath), "/usr/bin", "/bin"].join(":");
  const r = spawnSync("bash", [join(dir, "scripts", script)], { env: { PATH, HOME: dir }, encoding: "utf8", timeout: 30_000 });
  return `${r.stdout}${r.stderr}`;
}
const working = (v: string) => `[ "$1" = --version ] && echo ${v} || echo "RAN pnpm $*"`;
const PIN = /npx -y pnpm@\d+\.\d+\.\d+/;

test("run.sh does not use a pnpm older than 11, and says what to type instead", () => {
  for (const old of ["echo 'packages field missing or empty' >&2; exit 1", working("9.15.9"), working("10.33.0")]) {
    const out = firstRun("run.sh", old);
    assert.match(out, /RAN npx -y pnpm@\S+ install --frozen-lockfile/);
    assert.match(out, /RAN npx -y pnpm@\S+ demo/);
    assert.match(out, /npx -y pnpm@\S+ attacks/);
    assert.doesNotMatch(out, /RAN pnpm/);
  }
  const out = firstRun("run.sh", working("11.0.0"));
  assert.match(out, /RAN pnpm install --frozen-lockfile/);
  assert.doesNotMatch(out, PIN);
});

test("deploy-testnet.sh, run by hand, does not use a pnpm older than 11 either", () => {
  for (const old of ["exit 1", working("10.33.0")]) assert.match(firstRun("deploy-testnet.sh", old), /run {2}npx -y pnpm@\S+ install/);
  assert.match(firstRun("deploy-testnet.sh", working("12.23.0")), /run {2}pnpm install/);
});
