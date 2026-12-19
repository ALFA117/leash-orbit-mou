// Checks that what the README, SUBMISSION and the landing claim is still true on the public record.
// Read-only: GET requests to the landing, Horizon testnet and Soroban RPC. It signs nothing, moves no funds
// and needs no keys. Run it after a deploy and before submitting:
//
//   pnpm verify-live                          # production landing
//   pnpm verify-live http://localhost:8799    # a local copy of site/
//
// Exit code 1 if anything is wrong, with one line per problem.
import { readFileSync } from "node:fs";
import { Address, rpc, xdr } from "@stellar/stellar-sdk";

const SITE = (process.argv[2] ?? "https://leash-orbit-mou.vercel.app").replace(/\/$/, "");
const HORIZON = "https://horizon-testnet.stellar.org";
const RPC = "https://soroban-testnet.stellar.org";
const DOCS = ["README.md", "SUBMISSION.md", "CHANGELOG.md", "docs/USE-CHANNEL-GUARD.md", "web/proof.json"];

const problems: string[] = [];
let checks = 0;
const ok = (cond: unknown, what: string) => {
  checks++;
  if (!cond) problems.push(what);
};
const get = (url: string, init?: RequestInit) => fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });

// 1. The landing and its files
const page = await get(SITE + "/");
const html = page.ok ? await page.text() : "";
ok(page.status === 200, `landing answered ${page.status}`);
ok(html.includes("You set the limit"), "landing headline is missing");
for (const [path, min] of [["/demo.mp4", 1_000_000], ["/demo-poster.jpg", 10_000], ["/og.png", 10_000], ["/icon.svg", 100]] as const) {
  const r = await get(SITE + path, { method: "HEAD" });
  const size = Number(r.headers.get("content-length") ?? 0);
  ok(r.status === 200 && size >= min, `${path} answered ${r.status} with ${size} bytes`);
}
const proofRes = await get(SITE + "/proof.json");
ok(proofRes.status === 200, `/proof.json answered ${proofRes.status}`);

// The "Try to make Pepe overspend" box: a stranger is refused by channel-guard, an approved provider is allowed.
const tryIt = async (q: string) => {
  const r = await get(`${SITE}/api/try?${q}`);
  return r.ok ? ((await r.json()) as { allowed: boolean; by: string }) : { allowed: undefined, by: `HTTP ${r.status}` };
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
  ok(tx?.successful === true, `transaction ${h.slice(0, 8)}… ${r.status === 404 ? "not found on testnet" : tx ? "failed" : `Horizon answered ${r.status}`}`);
}

// 3. Every contract we link to is deployed (its instance is on the ledger, live or archived)
const server = new rpc.Server(RPC);
const contracts = [...new Set([...text.matchAll(/testnet\/contract\/(C[A-Z2-7]{55})/g)].map((m) => m[1] as string))];
for (const id of contracts) {
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({ contract: new Address(id).toScAddress(), key: xdr.ScVal.scvLedgerKeyContractInstance(), durability: xdr.ContractDataDurability.persistent }),
  );
  const res = await server.getLedgerEntries(key).catch((e: Error) => ({ entries: [], error: e.message }));
  ok(res.entries.length === 1, `contract ${id.slice(0, 8)}… not found on testnet${"error" in res ? ` (${res.error})` : ""}`);
}

console.log(`${SITE}: ${checks - problems.length} of ${checks} checks passed (${allHashes.size} transactions, ${contracts.length} contracts).`);
for (const p of problems) console.log(`  FAIL ${p}`);
process.exit(problems.length ? 1 : 0);
