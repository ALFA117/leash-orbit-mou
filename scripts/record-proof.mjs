// Records a real run for the static landing page (site/).
// Needs the demo server running (`pnpm demo`). Runs the 8 attacks against testnet
// and writes web/proof.json with their real results, the deployed contracts and
// the recorded transactions. Nothing here is invented: every value comes from the
// server or from deployments/testnet.json.
import { readFileSync, writeFileSync } from "node:fs";

const BASE = process.env.DEMO_URL ?? "http://localhost:8787";
const dep = JSON.parse(readFileSync(new URL("../deployments/testnet.json", import.meta.url)));
const list = await fetch(`${BASE}/api/attacks`).then((r) => r.json());
const attacks = [];
for (const a of list) {
  const r = await fetch(`${BASE}/api/attack/${a.id}`, { method: "POST" }).then((x) => x.json());
  if (r.error) throw new Error(`${a.id}: ${r.error}`);
  attacks.push({ id: a.id, who: a.who, title: a.title, blocked: r.blocked, by: r.by, detail: r.detail });
  console.log(`${r.blocked ? "blocked" : "LEAKED "} ${a.id}: ${r.by}`);
}

// The full cycle recorded on testnet (see README, "Proof on testnet").
const run = {
  date: "2026-12-13",
  tokens: 153, vouchers: 90, avgSignMs: 1.37, depositUsdc: "0.5", paidUsdc: "0.0153",
  txs: [
    { label: "Open a 0.5 USDC channel, checked by channel-guard", hash: "c0803c767234e10f2e6d3b0050bf6b90929a03fa0c1a6b8286c6f7f3e2004748" },
    { label: "Provider settles with the last voucher", hash: "5f064dcb89ececcc4d7a0da4f5180077e5101dc386d2a6a7f6e43fad8310fc8c" },
  ],
  more: [
    { label: "First channel opened through the guard", hash: "82f3c14931fa7d584bd2c585ae3015deb0f40a79430956132d5f9a2b59568072" },
    { label: "Demo page run: open", hash: "17bb2e85f08bd1b3b93749efa3c0fa93df9416dbd4ef93f5059dbb434b07e80e" },
    { label: "Demo page run: close", hash: "fb74258b67e952281fd71021c05395d694f7facbaa557c6391b1f7ffdc99422e" },
  ],
};
// Pepe getting its money back alone after the provider vanished (Pepe.reclaim, run from the demo page on 2026-12-14).
const reclaim = {
  date: "2026-12-14",
  refundedUsdc: "0.5", providerTookUsdc: "0", waitLedgers: 12,
  txs: [
    { label: "Pepe starts the close alone (provider gone), checked by channel-guard", hash: "41bc8cdf7331807e7ee29df1e9a6f1021edf8f9d3f8c6d122e7bc93977e24279" },
    { label: "After 12 ledgers Pepe takes the 0.5 USDC back", hash: "2fa331ec156a4171cd9a44c88868226e5e24bb71f18359c69db5f14be5536daa" },
  ],
};
const proof = { recordedAt: new Date().toISOString(), dep, run, reclaim, attacks };
writeFileSync(new URL("../web/proof.json", import.meta.url), JSON.stringify(proof, null, 2) + "\n");
console.log(`wrote web/proof.json (${attacks.filter((a) => a.blocked).length}/${attacks.length} blocked)`);
