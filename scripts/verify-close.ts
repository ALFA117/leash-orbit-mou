// Checks a channel cash-out from the public record: the last voucher is an argument of the close
// transaction, so anyone can verify its signature against the voucher key the chain stores.
//
//   pnpm verify-close 7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020
//   pnpm verify-close <close hash> --open <open hash>     # name the open (else it is looked up in web/proof.json)
//   pnpm verify-close --fixture test/fixtures/v6-close.json   # offline, from a saved copy
//   pnpm verify-close <close hash> --save-fixture <file>      # save what was read, for offline checks
//   pnpm verify-close <close hash> --json                     # the report as JSON
//
// Read-only: GET requests to Horizon testnet, read calls and one simulation on Soroban RPC. It signs
// nothing, moves no funds and needs no keys. Exit code 1 if any check fails.
// What it checks is listed in scripts/verify-close-lib.ts and docs/evidence/v6-run/README.md.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../src/lib/config.ts";
import { fetchEvidence, verifyClose, type RawEvidence } from "./verify-close-lib.ts";

const HORIZON = "https://horizon-testnet.stellar.org";
const RPC = "https://soroban-testnet.stellar.org";
/** The v6 run's voucher log (docs/evidence/v6-run): checked against the close it ends with. */
const LOG = join(ROOT, "docs/evidence/v6-run/vouchers.json");

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  argv.splice(i, 2);
  if (!v) throw new Error(`${name} needs a value`);
  return v;
};
const json = argv.includes("--json");
if (json) argv.splice(argv.indexOf("--json"), 1);
const fixture = flag("--fixture");
const save = flag("--save-fixture");
const openArg = flag("--open");
const hash = argv[0];
if (!fixture && !/^[0-9a-f]{64}$/.test(hash ?? "")) {
  console.error("usage: pnpm verify-close <close tx hash> [--open <open tx hash>] [--json] [--save-fixture <file>]\n       pnpm verify-close --fixture <file>");
  process.exit(2);
}

const dep = JSON.parse(readFileSync(join(ROOT, "deployments/testnet.json"), "utf8")) as Record<string, string | number>;

/** The open that goes with a close in web/proof.json: same txs list, label starting with "Open". */
function openFromProof(close: string): string | undefined {
  let found: string | undefined;
  const walk = (v: unknown) => {
    if (found || !v || typeof v !== "object") return;
    if (Array.isArray(v)) {
      const txs = v as { hash?: string; label?: string }[];
      if (txs.some((t) => t?.hash === close)) found = txs.find((t) => t?.hash !== close && /^open/i.test(t?.label ?? ""))?.hash;
      for (const x of v) walk(x);
    } else for (const x of Object.values(v)) walk(x);
  };
  walk(JSON.parse(readFileSync(join(ROOT, "web/proof.json"), "utf8")));
  return found;
}

let ev: RawEvidence;
if (fixture) {
  ev = JSON.parse(readFileSync(fixture, "utf8")) as RawEvidence;
} else {
  const fromProof = openArg ? undefined : openFromProof(hash!);
  const open = openArg ? { hash: openArg, from: "--open" } : fromProof ? { hash: fromProof, from: "web/proof.json" } : undefined;
  ev = await fetchEvidence(hash!, {
    passphrase: String(dep.networkPassphrase),
    rpcUrl: RPC,
    horizonUrl: HORIZON,
    ...(open ? { open } : {}),
    guardFallback: { address: String(dep.channelGuard), account: String(dep.pepeAccount), ruleId: Number(dep.agentRuleId), from: "deployments/testnet.json" },
  });
  if (save) {
    const note = "A close transaction and what pnpm verify-close read with it from testnet (Horizon and Soroban RPC). Raw XDR, as the network returned it. test/verify-close.test.ts checks it offline.";
    writeFileSync(save, JSON.stringify({ note, fetchedAt: new Date().toISOString(), rpcUrl: RPC, horizonUrl: HORIZON, ...ev }, null, 2) + "\n");
  }
}

const report = verifyClose(ev, { channelWasm: String(dep.channelWasmHash) });

// The published voucher log of the v6 run ends with the voucher this close cashed.
if (existsSync(LOG)) {
  const log = JSON.parse(readFileSync(LOG, "utf8")) as { closeTx: string; vouchers: { amount: string; tokens: number }[] };
  if (log.closeTx === ev.close.hash) {
    const last = log.vouchers.at(-1);
    const tokens = log.vouchers.reduce((s, v) => s + v.tokens, 0);
    const ok = last?.amount === String(report.facts.amount);
    report.checks.push({ ok, what: `the published voucher log's last cumulative amount (${last?.amount}, voucher ${log.vouchers.length} of ${log.vouchers.length}, ${tokens} tokens) is the amount the close cashed` });
    report.lines.push(`voucher log docs/evidence/v6-run/vouchers.json: ${log.vouchers.length} vouchers, ${tokens} tokens, last amount ${last?.amount}`);
  }
}

const failed = report.checks.filter((c) => !c.ok);
if (json) {
  console.log(JSON.stringify(report, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
} else {
  for (const l of report.lines) console.log(l);
  console.log("");
  for (const c of report.checks) console.log(`${c.ok ? "  ok  " : "  FAIL"} ${c.what}`);
  for (const n of report.notes) console.log(`  note ${n}`);
  console.log("");
  console.log(`${report.checks.length - failed.length} of ${report.checks.length} checks passed${fixture ? ` (offline, from ${fixture})` : " (testnet)"}.`);
}
process.exit(failed.length ? 1 : 0);
