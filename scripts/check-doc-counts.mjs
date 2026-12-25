#!/usr/bin/env node
// Checks that the docs state the real number of TypeScript tests.
//
//   node scripts/check-doc-counts.mjs tests.txt   # read the output of `pnpm test` from a file
//   pnpm test | node scripts/check-doc-counts.mjs -   # or from stdin
//   node scripts/check-doc-counts.mjs             # run the tests itself, then check
//
// It reads the total from node --test's summary ("ℹ tests 286" with the spec reporter,
// "# tests 286" with tap), then finds every "<N> TypeScript tests" in the docs below.
// Exit 1 if one of them says another number, or if no total or no mention is found.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DOCS = ["README.md", "SUBMISSION.md", "AGENTS.md", "docs/AI-USE.md"];

function testOutput(arg) {
  if (arg === "-") return readFileSync(0, "utf8");
  if (arg) return readFileSync(arg, "utf8");
  const env = { ...process.env };
  env.LEASH_DATA_DIR ??= mkdtempSync(join(tmpdir(), "lom-count-"));
  // node --test expands the glob itself, so no shell is needed.
  const run = spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-reporter=spec", "test/*.test.ts"], {
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return `${run.stdout}\n${run.stderr}`;
}

const output = testOutput(process.argv[2]);
const totals = [...output.matchAll(/^(?:ℹ|#) tests (\d+)\s*$/gm)].map((m) => Number(m[1]));
if (totals.length === 0) {
  console.error('check-doc-counts: no "tests N" summary in the test output; did the tests run?');
  process.exit(1);
}
const count = totals[totals.length - 1];

let mentions = 0;
const wrong = [];
for (const file of DOCS) {
  const lines = readFileSync(file, "utf8").split("\n");
  lines.forEach((line, i) => {
    for (const m of line.matchAll(/\b(\d[\d,]*) TypeScript tests\b/g)) {
      mentions++;
      const n = Number(m[1].replaceAll(",", ""));
      if (n !== count) wrong.push(`${file}:${i + 1}: says "${m[0]}"`);
    }
  });
}

if (mentions === 0) {
  console.error(`check-doc-counts: no "<N> TypeScript tests" found in ${DOCS.join(", ")}`);
  process.exit(1);
}
if (wrong.length > 0) {
  console.error(`check-doc-counts: the tests report ${count}, but:`);
  for (const w of wrong) console.error(`  ${w}`);
  console.error(`Write "${count} TypeScript tests" there.`);
  process.exit(1);
}
console.log(`check-doc-counts: ${count} TypeScript tests, and all ${mentions} mentions in the docs agree.`);
