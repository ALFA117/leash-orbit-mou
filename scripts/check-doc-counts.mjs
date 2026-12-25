#!/usr/bin/env node
// Checks that the docs state the real number of TypeScript tests and of contract tests.
//
//   node scripts/check-doc-counts.mjs tests.txt   # read the output of `pnpm test` from a file
//   pnpm test | node scripts/check-doc-counts.mjs -   # or from stdin
//   node scripts/check-doc-counts.mjs             # run the TypeScript tests itself, then check
//   node scripts/check-doc-counts.mjs --contracts cargo.txt   # the output of `cargo test --workspace 2>&1` (or - for stdin)
//
// TypeScript: the total comes from node --test's summary ("ℹ tests 286" with the spec reporter, "# tests 286" with
// tap). Contracts: cargo prints one "test result" line per crate, so the script adds them up and also knows the
// count of channel-guard, of our two crates (channel-guard and pepe-account) and of the two vendored ones.
// It then finds every sentence in the docs below that states one of those numbers.
// Exit 1 if one of them says another number, or if no total or no mention is found.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DOCS = ["README.md", "SUBMISSION.md", "AGENTS.md", "docs/AI-USE.md", "docs/OPERATIONS.md", "docs/HISTORY.md", "docs/TESTING.md"];

const fail = (...lines) => {
  for (const line of lines) console.error(line);
  process.exit(1);
};
const read = (arg) => readFileSync(arg === "-" ? 0 : arg, "utf8");

function runTypeScriptTests() {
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

// Each check is { what, count, patterns }; every pattern captures the number a doc states.
function typeScriptChecks(output) {
  const totals = [...output.matchAll(/^(?:ℹ|#) tests (\d+)\s*$/gm)].map((m) => Number(m[1]));
  if (totals.length === 0) fail('check-doc-counts: no "tests N" summary in the test output; did the tests run?');
  // "<N> TypeScript tests" (also across a line break), "`pnpm test` runs <N> tests", and
  // "TypeScript tests from 11 to <N>" (11 is what 13 December had).
  const patterns = [
    /\b(\d[\d,]*)\s+TypeScript\s+tests\b/g,
    /`pnpm test` runs (\d[\d,]*) (?:TypeScript )?tests\b/g,
    /\bTypeScript\s+tests\s+(?:went\s+)?from\s+11\s+to\s+(\d+(?:,\d{3})*)\b/g,
  ];
  return [{ what: "TypeScript tests", count: totals[totals.length - 1], patterns }];
}

function contractChecks(output) {
  // "Running unittests src/lib.rs (target/…/channel_guard-<hash>)", then "test result: ok. 88 passed; 0 failed; …".
  const passed = {};
  let crate;
  for (const line of output.split("\n")) {
    const suite = line.match(/\bRunning .*\/([a-z0-9_]+)-[0-9a-f]+(?:\.exe)?\)/) ?? line.match(/\bDoc-tests (\w+)/);
    if (suite) crate = suite[1];
    const result = line.match(/^test result: (\w+)\. (\d+) passed; (\d+) failed; (\d+) ignored/);
    if (!result) continue;
    if (result[1] !== "ok" || result[4] !== "0") fail(`check-doc-counts: ${crate}: failed or ignored tests: ${line}`);
    passed[crate] = (passed[crate] ?? 0) + Number(result[2]);
  }
  for (const name of ["channel_guard", "pepe_account", "channel", "channel_factory"]) {
    if (!passed[name]) fail(`check-doc-counts: no tests of ${name} in the cargo output; did cargo test --workspace run?`);
  }
  return [
    {
      what: "contract tests",
      count: Object.values(passed).reduce((a, b) => a + b, 0),
      // Not "16 contract tests" (what v1 had) and not "from 16 to 88 contract tests" (channel-guard, below).
      patterns: [/(?<!\bto )\b(?!16\b)(\d+)\s+contract\s+tests\b/g],
    },
    {
      what: "channel-guard tests",
      count: passed.channel_guard,
      patterns: [
        /\bchannel-guard (\d+),/g,
        /\b(\d+) for channel-guard\b/g,
        /\b(\d+) channel-guard tests\b/g,
        /\bfrom 16 to (\d+)\b/g,
      ],
    },
    {
      what: "contract tests of ours (channel-guard and pepe-account)",
      count: passed.channel_guard + passed.pepe_account,
      patterns: [/\b(\d+) (?:of them |of )?ours\b/g],
    },
    {
      what: "contract tests that came with the vendored channel and factory",
      count: passed.channel + passed.channel_factory,
      patterns: [/\b(\d+) (?:that )?came with the vendored\b/g],
    },
  ];
}

const args = process.argv.slice(2);
const contracts = args[0] === "--contracts";
if (contracts && !args[1]) fail("usage: node scripts/check-doc-counts.mjs --contracts <cargo test output, or ->");
const checks = contracts ? contractChecks(read(args[1])) : typeScriptChecks(args[0] ? read(args[0]) : runTypeScriptTests());

const texts = DOCS.map((file) => [file, readFileSync(file, "utf8")]);
let failed = false;
for (const { what, count, patterns } of checks) {
  let mentions = 0;
  const wrong = [];
  for (const [file, text] of texts) {
    const seen = new Set();
    for (const re of patterns) {
      for (const m of text.matchAll(re)) {
        const at = m.index + m[0].indexOf(m[1]);
        if (seen.has(at)) continue;
        seen.add(at);
        mentions++;
        const line = text.slice(0, at).split("\n").length;
        if (Number(m[1].replaceAll(",", "")) !== count) wrong.push(`${file}:${line}: says "${m[0].replace(/\s+/g, " ")}"`);
      }
    }
  }
  if (mentions === 0) {
    failed = true;
    console.error(`check-doc-counts: no mention of the ${count} ${what} found in ${DOCS.join(", ")}`);
  } else if (wrong.length > 0) {
    failed = true;
    console.error(`check-doc-counts: ${count} ${what} ran, but:`);
    for (const w of wrong) console.error(`  ${w}`);
  } else {
    console.log(`check-doc-counts: ${count} ${what}, and all ${mentions} mentions in the docs agree.`);
  }
}
if (failed) process.exit(1);
