// `pnpm smoke [url]`: the live product answers the way the docs say, checked in about half a minute.
// Keyless and read-only: it asks the landing's "Try to make Pepe overspend" box (GET /api/try, which only
// simulates, signed with public Pepe's published key) six questions whose verdicts the docs promise, checks that
// the fee account of the box's one real send can still pay (Horizon, read-only), then runs `pnpm verify-live`
// against the same site. It never asks for a real send. One PASS or FAIL line per case, then a total.
//
//   pnpm smoke                                  # production landing
//   pnpm smoke https://<another-deploy-of-site>
//
// Exit code 1 on any surprise.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SITE = (process.argv[2] ?? "https://leash-orbit-mou.vercel.app").replace(/\/$/, "");
const pub = JSON.parse(readFileSync(new URL("../deployments/public-pepe.json", import.meta.url), "utf8")) as { providers: string[]; dailyLimit: string; merchants?: string[]; agentSecretHex: string };
const merchant = pub.merchants?.[0] ?? "";
const approved = pub.providers[0]!;
const budget = Number(pub.dailyLimit) / 1e7;
const over = Math.round((budget + 0.1) * 1e7) / 1e7;

interface Verdict {
  allowed?: boolean;
  realOk?: boolean;
  by: string;
  ms?: number;
}
interface Case {
  name: string;
  query: string;
  expect: string;
  pass(v: Verdict): boolean;
}

const refusedBy = (code: RegExp) => (v: Verdict) => v.allowed === false && code.test(v.by);
const cases: Case[] = [
  { name: "a stranger the owner never approved", query: "action=open&to=random&usdc=0.1&wait=12", expect: "ProviderNotApproved", pass: refusedBy(/ProviderNotApproved/) },
  {
    name: "an approved provider, 0.1 USDC",
    query: `action=open&to=${approved}&usdc=0.1&wait=12`,
    expect: "allowed, or BudgetExceeded if today's budget is already spent",
    pass: (v) => v.allowed === true || refusedBy(/BudgetExceeded/)(v),
  },
  { name: `${over} USDC, over the ${budget} USDC daily budget`, query: `action=open&to=${approved}&usdc=${over}&wait=12`, expect: "BudgetExceeded", pass: refusedBy(/BudgetExceeded/) },
  { name: "a payment key the thief made", query: `action=open&to=${approved}&usdc=0.1&wait=12&key=thief`, expect: "CommitmentKeyNotApproved", pass: refusedBy(/CommitmentKeyNotApproved/) },
  { name: "a direct transfer, outside any channel", query: "action=transfer&to=random&usdc=0.1", expect: "MerchantNotApproved", pass: refusedBy(/MerchantNotApproved/) },
  {
    // GET only: this never sends. It checks that the deployed function offers the one real send.
    name: "0.01 USDC to the approved merchant offers Send it for real",
    query: `action=transfer&to=${merchant}&usdc=0.01`,
    expect: "allowed with realOk: true, or BudgetExceeded if today's budget is already spent",
    pass: (v) => (v.allowed === true && v.realOk === true) || refusedBy(/BudgetExceeded/)(v),
  },
];

async function ask(query: string): Promise<Verdict> {
  try {
    const r = await fetch(`${SITE}/api/try?${query}`, { signal: AbortSignal.timeout(45_000) });
    const body = (await r.json().catch(() => ({}))) as Verdict & { error?: string };
    if (!r.ok) return { by: `HTTP ${r.status}${body.error ? ` (${body.error})` : ""}` };
    return body;
  } catch (e) {
    return { by: `no answer: ${(e as Error).message}` };
  }
}

console.log(`smoke test of ${SITE} at ${new Date().toISOString()}, Stellar testnet`);
let failed = 0;
// One at a time: the box shares the public testnet RPC and allows a few tries a minute per visitor.
for (const c of cases) {
  const v = await ask(c.query);
  const ok = c.pass(v);
  if (!ok) failed++;
  const verdict = v.allowed === true ? `allowed (${v.by})` : v.by;
  console.log(`${ok ? "PASS" : "FAIL"}  ${c.name}: ${verdict}${v.ms !== undefined ? ` (${v.ms} ms)` : ""}${ok ? "" : `; expected ${c.expect}`}`);
}

// The fee account of the box's real sends: public, so anyone can empty it. It needs a few XLM to pay fees.
const feeAccount = Keypair.fromRawEd25519Seed(Buffer.from(pub.agentSecretHex, "hex")).publicKey();
let feeLine: string;
try {
  const r = await fetch(`https://horizon-testnet.stellar.org/accounts/${feeAccount}`, { signal: AbortSignal.timeout(20_000) });
  const body = (await r.json().catch(() => ({}))) as { balances?: { asset_type: string; balance: string }[] };
  const xlm = Number(body.balances?.find((b) => b.asset_type === "native")?.balance ?? 0);
  const ok = r.ok && xlm >= 10;
  if (!ok) failed++;
  feeLine = `${ok ? "PASS" : "FAIL"}  fee account of the real sends ${feeAccount}: ${r.ok ? `${xlm} testnet XLM` : `HTTP ${r.status}`}${ok ? "" : r.status === 404 ? `; create it again: curl "https://friendbot.stellar.org/?addr=${feeAccount}"` : `; add testnet XLM: curl "https://friendbot.stellar.org/?addr=${feeAccount}", or send it from any account`}`;
} catch (e) {
  failed++;
  feeLine = `FAIL  fee account of the real sends ${feeAccount}: no answer from Horizon (${(e as Error).message})`;
}
console.log(feeLine);

// Every link in the docs, the landing's files and the deployment's ledger entries.
const live = spawnSync(process.execPath, ["--import", "tsx", "scripts/verify-live.ts", SITE], { cwd: ROOT, encoding: "utf8" });
const lines = `${live.stdout ?? ""}${live.status === 0 ? "" : (live.stderr ?? "")}`.trim().split("\n").filter(Boolean);
if (live.status !== 0) failed++;
console.log(`${live.status === 0 ? "PASS" : "FAIL"}  verify-live: ${lines[0] ?? `exited with ${live.status ?? live.signal}`}`);
for (const l of lines.slice(1)) console.log(`      ${l.trim()}`);

const total = cases.length + 2;
console.log(failed ? `smoke: ${failed} of ${total} checks FAILED against ${SITE}` : `smoke: all ${total} checks passed against ${SITE}`);
process.exit(failed ? 1 : 0);
