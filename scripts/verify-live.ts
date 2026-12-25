// Checks that what the README, SUBMISSION and the landing claim is still true on the public record,
// and that no contract instance or wasm code of the current deployment (deployments/testnet.json,
// deployments/public-pepe.json) expires on testnet within 10 days; older linked contracts and Circle's
// USDC contract (not ours to deploy) only warn.
// It also runs the checks of `pnpm verify-close` on the headline cash-out in web/proof.json.
// Read-only: GET requests to the landing and Horizon testnet, read calls to Soroban RPC. It signs nothing,
// moves no funds and needs no keys. Run it after a deploy and before submitting:
//
//   pnpm verify-live                          # production landing
//   pnpm verify-live http://localhost:8799    # a local copy of site/
//
// Exit code 1 if anything is wrong, with one line per problem.
import { readFileSync } from "node:fs";
import { Address, rpc, xdr } from "@stellar/stellar-sdk";
import { CHANNEL_GUARD_V6_WASM, checkVoucherLog, fetchEvidence, type PublishedLog, verifyClose } from "./verify-close-lib.ts";

const SITE = (process.argv[2] ?? "https://leash-orbit-mou.vercel.app").replace(/\/$/, "");
const HORIZON = "https://horizon-testnet.stellar.org";
const RPC = "https://soroban-testnet.stellar.org";
const DOCS = [
  "README.md",
  "SUBMISSION.md",
  "CHANGELOG.md",
  "docs/USE-CHANNEL-GUARD.md",
  "docs/COSTS.md",
  "docs/MPP-INTEROP.md",
  "docs/HISTORY.md",
  "docs/OPERATIONS.md",
  "docs/DESIGN.md",
  "docs/FIXES.md",
  "docs/TESTING.md",
  "docs/MAINNET.md",
  "docs/SELL-PER-TOKEN.md",
  "docs/evidence/v6-run/README.md",
  "web/proof.json",
];

const problems: string[] = [];
let checks = 0;
const ok = (cond: unknown, what: string) => {
  checks++;
  if (!cond) problems.push(what);
};
/** A site that does not answer is a failed check, not a crash: status 599 carries the network error. */
const get = (url: string, init?: RequestInit) =>
  fetch(url, { ...init, signal: AbortSignal.timeout(20_000) }).catch((e: Error) => new Response(null, { status: 599, statusText: `no answer (${e.message})` }));
const said = (r: Response) => (r.status === 599 ? r.statusText : `answered ${r.status}`);

// 1. The landing and its files
const page = await get(SITE + "/");
const html = page.ok ? await page.text() : "";
ok(page.status === 200, `landing ${said(page)}`);
ok(html.includes("You set the limit"), "landing headline is missing");
for (const [path, min] of [["/demo.mp4", 1_000_000], ["/demo-uncut-v5.mp4", 1_000_000], ["/demo-poster.jpg", 10_000], ["/og.png", 10_000], ["/icon.svg", 100]] as const) {
  const r = await get(SITE + path, { method: "HEAD" });
  const size = Number(r.headers.get("content-length") ?? 0);
  ok(r.status === 200 && size >= min, `${path} ${said(r)} with ${size} bytes`);
}
const proofRes = await get(SITE + "/proof.json");
ok(proofRes.status === 200, `/proof.json ${said(proofRes)}`);

// The "Try to make Pepe overspend" box: a stranger is refused by channel-guard, an approved provider is allowed.
const tryIt = async (q: string) => {
  let r = await get(`${SITE}/api/try?${q}`);
  // 502: the public testnet RPC did not answer the box. That says nothing about the leash, so it is asked again.
  for (let n = 0; n < 3 && r.status === 502; n++) {
    await new Promise((done) => setTimeout(done, 5_000 * 2 ** n));
    r = await get(`${SITE}/api/try?${q}`);
  }
  return r.ok ? ((await r.json()) as { allowed: boolean; by: string }) : { allowed: undefined, by: said(r) };
};
const stranger = await tryIt("action=open&to=random&usdc=0.1&wait=12");
ok(stranger.allowed === false && stranger.by.includes("ProviderNotApproved"), `/api/try let a stranger through or failed: ${stranger.by}`);
const approved = await tryIt(`action=open&to=${JSON.parse(readFileSync("deployments/public-pepe.json", "utf8")).providers[0]}&usdc=0.1&wait=12`);
ok(approved.allowed === true || /BudgetExceeded/.test(approved.by), `/api/try refused an approved provider: ${approved.by}`);
const thief = await tryIt(`action=open&to=${JSON.parse(readFileSync("deployments/public-pepe.json", "utf8")).providers[0]}&usdc=0.1&wait=12&key=thief`);
ok(thief.allowed === false && thief.by.includes("CommitmentKeyNotApproved"), `/api/try let a thief's payment key through or failed: ${thief.by}`);

// 2. Every transaction we link to exists on testnet and succeeded
const text = DOCS.map((f) => readFileSync(f, "utf8")).join("\n");
const hashes = [...new Set([...text.matchAll(/testnet\/tx\/([0-9a-f]{64})/g)].map((m) => m[1] as string))];
const proofHashes = [...readFileSync("web/proof.json", "utf8").matchAll(/"hash":\s*"([0-9a-f]{64})"/g)].map((m) => m[1] as string);
const allHashes = new Set([...hashes, ...proofHashes]);
for (const h of allHashes) {
  const r = await get(`${HORIZON}/transactions/${h}`);
  const tx = r.ok ? ((await r.json()) as { successful: boolean }) : null;
  ok(tx?.successful === true, `transaction ${h.slice(0, 8)}… ${r.status === 404 ? "not found on testnet" : tx ? "failed" : `Horizon ${said(r)}`}`);
}

// 3. Every contract we link to is deployed (its instance is on the ledger, live or archived)
const server = new rpc.Server(RPC);
const contracts = [...new Set([...text.matchAll(/testnet\/contract\/(C[A-Z2-7]{55})/g)].map((m) => m[1] as string))];
// The deployment the demo, the try-it box and the docs' commands use now: deployments/testnet.json and public Pepe.
const dep = JSON.parse(readFileSync("deployments/testnet.json", "utf8")) as Record<string, string>;
const pubPepe = JSON.parse(readFileSync("deployments/public-pepe.json", "utf8")) as Record<string, string>;
const current = new Map<string, string>([
  [dep.usdc!, "USDC"],
  [dep.factory!, "channel factory"],
  [dep.ed25519Verifier!, "Ed25519 verifier"],
  [dep.channelGuard!, "channel-guard"],
  [dep.pepeAccount!, "Pepe's account"],
  [pubPepe.pepeAccount!, "public Pepe"],
]);
// Circle's testnet USDC contract is current (it must exist), but this repository neither deploys nor extends it:
// its TTL only warns, with the command anyone can run to extend it (extending is permissionless).
const notOurs = new Map<string, string>([[dep.usdc!, `stellar contract extend --id ${dep.usdc} --ledgers-to-extend 1036800 --source <any funded identity> --network testnet`]]);
/** Ledger entries that expire unless someone extends them: contract instances and their wasm code. */
const ttl: { what: string; liveUntil: number; current: boolean; fix?: string }[] = [];
const codes = new Map<string, { what: string; current: boolean }>([[dep.channelWasmHash!, { what: "payment channel code", current: true }]]);
for (const id of new Set([...contracts, ...current.keys()])) {
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({ contract: new Address(id).toScAddress(), key: xdr.ScVal.scvLedgerKeyContractInstance(), durability: xdr.ContractDataDurability.persistent }),
  );
  const res = await server.getLedgerEntries(key).catch((e: Error) => ({ entries: [], error: e.message }));
  ok(res.entries.length === 1, `contract ${id.slice(0, 8)}… not found on testnet${"error" in res ? ` (${res.error})` : ""}`);
  const entry = res.entries[0];
  if (!entry) continue;
  const name = `${current.get(id) ?? "contract"} ${id.slice(0, 8)}…`;
  const fix = notOurs.get(id);
  ttl.push({ what: `${name} instance`, liveUntil: entry.liveUntilLedgerSeq ?? 0, current: current.has(id) && !fix, ...(fix ? { fix } : {}) });
  const v = entry.val;
  if (v.type === "contractData" && v.contractData.val.type === "scvContractInstance") {
    const exe = v.contractData.val.instance.executable;
    if (exe.type === "contractExecutableWasm") {
      const hash = exe.wasmHash.toString();
      const seen = codes.get(hash);
      if (!seen?.current) codes.set(hash, { what: `${name} code`, current: current.has(id) });
    }
  }
}

// 4. Nothing the current deployment needs is about to be archived. Persistent entries live until a ledger
//    number; after it they are archived and every call that touches them fails until someone restores them.
const MIN_DAYS = 10;
const latest = await server.getLatestLedger();
const codeRes = await server
  .getLedgerEntries(...[...codes.keys()].map((hash) => xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash }))))
  .catch((e: Error) => ({ entries: [], error: e.message }));
const codeLive = new Map(codeRes.entries.map((e) => [e.key.type === "contractCode" ? e.key.contractCode.hash.toString() : "", e.liveUntilLedgerSeq ?? 0]));
for (const [hash, c] of codes) {
  const liveUntil = codeLive.get(hash);
  if (c.current) ok(liveUntil !== undefined, `${c.what} (wasm ${hash.slice(0, 8)}…) not found on testnet${"error" in codeRes ? ` (${codeRes.error})` : ""}`);
  if (liveUntil !== undefined) ttl.push({ what: `${c.what} (wasm ${hash.slice(0, 8)}…)`, liveUntil, current: c.current });
}
// Seconds per ledger, measured over the ledgers the RPC keeps (about a week); 5 s is the network's target.
const span = await server.getLedgers({ startLedger: latest.sequence, pagination: { limit: 1 } }).catch(() => undefined);
const measured = span && span.latestLedger > span.oldestLedger ? (Number(span.latestLedgerCloseTime) - Number(span.oldestLedgerCloseTime)) / (span.latestLedger - span.oldestLedger) : NaN;
const secsPerLedger = Number.isFinite(measured) && measured > 0 ? measured : 5;
const days = (liveUntil: number) => ((liveUntil - latest.sequence) * secsPerLedger) / 86_400;
const fewest = (list: typeof ttl) => list.reduce<(typeof ttl)[number] | undefined>((m, t) => (!m || t.liveUntil < m.liveUntil ? t : m), undefined);
const describe = (t: (typeof ttl)[number]) => (days(t.liveUntil) < 0 ? `${t.what} is archived` : `${t.what} has ${days(t.liveUntil).toFixed(1)} days left`);
const warnings: string[] = [];
for (const t of ttl) {
  if (t.current) ok(days(t.liveUntil) >= MIN_DAYS, `${describe(t)} on testnet, under ${MIN_DAYS}: extend it (stellar contract extend)`);
  else if (days(t.liveUntil) < MIN_DAYS)
    warnings.push(t.fix ? `${describe(t)} (not deployed by this repository: a warning only; extend it with  ${t.fix})` : `${describe(t)} (an older deployment the docs link to: a warning only)`);
}
const now = fewest(ttl.filter((t) => t.current));
const older = fewest(ttl.filter((t) => !t.current && !t.fix));

// 5. The headline cash-out: its last voucher (the close's arguments) is signed by the voucher key the chain
//    stores, the channel follows from its open, the money split matches, and the published voucher log ends
//    with that voucher (the same checks as pnpm verify-close). channel-guard's records must come from the
//    deployed channel-guard.
const run = (JSON.parse(readFileSync("web/proof.json", "utf8")) as { run?: { txs?: { label: string; hash: string }[] } }).run;
const runOpen = run?.txs?.find((t) => /^open/i.test(t.label))?.hash;
const runClose = run?.txs?.find((t) => t.hash !== runOpen)?.hash;
if (runOpen && runClose) {
  const report = await fetchEvidence(runClose, {
    passphrase: dep.networkPassphrase!,
    rpcUrl: RPC,
    horizonUrl: HORIZON,
    server,
    open: { hash: runOpen, from: "web/proof.json" },
    guardFallback: { address: dep.channelGuard!, account: dep.pepeAccount!, ruleId: Number(dep.agentRuleId), from: "deployments/testnet.json" },
  })
    .then((ev) => {
      const r = verifyClose(ev, { channelWasm: dep.channelWasmHash!, channelGuard: dep.channelGuard!, guardWasm: CHANNEL_GUARD_V6_WASM });
      checkVoucherLog(r, JSON.parse(readFileSync("docs/evidence/v6-run/vouchers.json", "utf8")) as PublishedLog);
      r.checks.push({ ok: r.facts.guard === dep.channelGuard, what: `channel-guard's records were read from the deployed channel-guard (${r.facts.guard ?? "none read"})` });
      return r;
    })
    .catch((e: Error) => ({ checks: [{ ok: false, what: `could not read it (${e.message})` }] }));
  for (const c of report.checks) ok(c.ok, `close ${runClose.slice(0, 8)}… (pnpm verify-close): ${c.what}`);
} else ok(false, "web/proof.json has no run with an open and a close");

const ttlLine =
  `TTL at ledger ${latest.sequence} (${secsPerLedger.toFixed(1)} s a ledger${Number.isFinite(measured) ? "" : ", assumed"}): ` +
  `current deployment ${now ? `${days(now.liveUntil).toFixed(1)} days left at the fewest (${now.what})` : "not read"}` +
  (older ? `; older linked contracts ${days(older.liveUntil).toFixed(1)} days (${older.what})` : "");

console.log(`${SITE}: ${checks - problems.length} of ${checks} checks passed (${allHashes.size} transactions, ${contracts.length} contracts, ${ttl.length} ledger entries' TTL).`);
console.log(`  ${ttlLine}`);
for (const w of warnings) console.log(`  WARN ${w}`);
for (const p of problems) console.log(`  FAIL ${p}`);
process.exit(problems.length ? 1 : 0);
