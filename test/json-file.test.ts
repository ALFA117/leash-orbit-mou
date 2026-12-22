/** Local state files shared by several processes (`pnpm demo` and `pnpm gateway` on one data directory). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJson, updateJson, writeJson } from "../src/lib/json-file.ts";

const fresh = () => join(mkdtempSync(join(tmpdir(), "leash-json-")), "state.json");

test("a write leaves the file and nothing else: no temporary file, no lock", () => {
  const file = fresh();
  writeJson(file, { a: 1 });
  writeJson(file, { a: 2 });
  assert.deepEqual(readJson(file), { a: 2 });
  assert.deepEqual(readdirSync(join(file, "..")), ["state.json"]);
});

test("a read-change-write sees the last write", () => {
  const file = fresh();
  for (let i = 0; i < 50; i++) updateJson(file, (n) => ((n as number | undefined) ?? 0) + 1);
  assert.equal(readJson(file), 50);
});

test("a lock left by a process that is gone is taken over", () => {
  const file = fresh();
  // The id of a process that has just ended.
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  writeFileSync(`${file}.lock`, `${gone} ${Date.now()} left-behind`);
  const t0 = Date.now();
  writeJson(file, { ok: true });
  assert.ok(Date.now() - t0 < 2_000);
  assert.deepEqual(readJson(file), { ok: true });
  assert.deepEqual(readdirSync(join(file, "..")), ["state.json"]);
});

test("a lock older than any write is taken over, even if its process id is in use again", () => {
  const file = fresh();
  writeFileSync(`${file}.lock`, `${process.ppid} ${Date.now() - 60_000} left-behind`);
  writeJson(file, { ok: true });
  assert.deepEqual(readJson(file), { ok: true });
});

test("a file that is not JSON is named in the error", () => {
  const file = fresh();
  writeFileSync(file, "{ half");
  assert.throws(() => readJson(file), (e: Error) => e.message.includes(file) && /not valid JSON/.test(e.message));
  assert.equal(readJson(join(file, "..", "missing.json")), undefined);
});
