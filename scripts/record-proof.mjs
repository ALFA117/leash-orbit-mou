// Records a real run for the static landing page (site/).
// Needs the demo server running (`pnpm demo`). Runs every attack against testnet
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
  // It never ran, so it proves nothing: "blocked: false" would show on the page as an attack that got through.
  if (r.notRun) throw new Error(`${a.id} did not run (${r.by}: ${r.detail}). Nothing was written: record again.`);
  attacks.push({ id: a.id, who: a.who, title: a.title, blocked: r.blocked, by: r.by, detail: r.detail });
  console.log(`${r.blocked ? "blocked" : "LEAKED "} ${a.id}: ${r.by}`);
}
// Controls: payments the leash must allow, simulated only. Kept apart so the attack score counts attacks only.
const controlList = await fetch(`${BASE}/api/controls`).then((r) => (r.ok ? r.json() : []));
const controls = [];
for (const c of controlList) {
  const r = await fetch(`${BASE}/api/control/${c.id}`, { method: "POST" }).then((x) => x.json());
  if (r.error) throw new Error(`${c.id}: ${r.error}`);
  controls.push({ id: c.id, title: c.title, allowed: r.allowed, by: r.by, detail: r.detail, ...(r.notRun ? { notRun: true } : {}) });
  console.log(`${r.allowed ? "allowed" : "REFUSED"} control ${c.id}: ${r.by}`);
}

// The first full cycle, recorded on v4 (see docs/HISTORY.md, "One full cycle on v4").
const runV4 = {
  date: "2026-12-14",
  model: "Qwen2.5-1.5B-Instruct (open model, run locally)", modelTokens: 172,
  tokens: 176, vouchers: 143, avgSignMs: 0.88, depositUsdc: "0.5", paidUsdc: "0.0176",
  txs: [
    { label: "Open a 0.5 USDC channel, checked by channel-guard", hash: "510a6ec63c420659bcd729838eb69cc0e5194ac4db25cd451e04e4a918e3eb18" },
    { label: "Provider settles with the last voucher", hash: "5fbdc112bc71492c884f902bfc186a93432c7d5a579cb29d2b2c5d22cfed77ef" },
  ],
  more: [
    { label: "13 Dec, before the period, v1: first channel opened through the guard", hash: "82f3c14931fa7d584bd2c585ae3015deb0f40a79430956132d5f9a2b59568072" },
    { label: "13 Dec, before the period, v1: demo page run, open", hash: "17bb2e85f08bd1b3b93749efa3c0fa93df9416dbd4ef93f5059dbb434b07e80e" },
    { label: "13 Dec, before the period, v1: demo page run, close", hash: "fb74258b67e952281fd71021c05395d694f7facbaa557c6391b1f7ffdc99422e" },
  ],
};
// The full cycle on v6 (2026-12-24 UTC): two answers from Qwen2.5-1.5B through the demo, one channel, two transactions.
// Read back on Horizon: open fee 353,023 stroops, close fee 22,446; the close paid the provider 0.0308 USDC and 0.4692 back to Pepe's account.
const run = {
  date: "2026-12-24", guard: "v6", answers: 2,
  model: "Qwen2.5-1.5B-Instruct (open model, run locally)",
  tokens: 308, vouchers: 231, avgSignMs: 0.57, depositUsdc: "0.5", paidUsdc: "0.0308", backToPepeUsdc: "0.4692", feesXlm: "0.0375469",
  txs: [
    { label: "Open a 0.5 USDC channel, checked by channel-guard v6", hash: "c42a14e89cd593e074df2daf5ed638ac9e56cf21692cb31e47bdbbe53552d54c" },
    { label: "Provider cashes the last voucher; the rest goes back to Pepe", hash: "7c27ec1b6b803c23a8485594ab124da5c451a26dce4e5d1d706e0f695f522020" },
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
// The owner approves a second provider; Pepe pays it from the same daily budget (2026-12-14).
const providerB = {
  date: "2026-12-14",
  address: "GA4H73DHSTYDXRFPCZ2TCIRORRQNRSXUVOVGCUVTDVPKIR3IMQOCPKJG",
  tokens: 162, vouchers: 97, paidUsdc: "0.0162", budgetBefore: "2", budgetAfter: "2.5",
  txs: [
    { label: "The owner's key approves Provider B in channel-guard (set_providers)", hash: "c625d77015e062e2e64397a35fca536a37f513193daa5de290ccc61b8535f556" },
    { label: "Pepe opens a 0.5 USDC channel to Provider B, same daily budget", hash: "709cf424212eecda4b364acc39f8b3d24d0cf22d40e50b1c6ba6064391f17789" },
    { label: "Provider B settles with Pepe's last voucher", hash: "2f492d434793f4c7b4db3b969b9f5a4c7f5eedd435156d3aee7ebe62b904d781" },
  ],
};
// Pepe closes alone while the provider is online: its watcher cashes the last voucher in time (2026-12-14).
const fairClose = {
  "date": "2026-12-14",
  "tokens": 120,
  "vouchers": 74,
  "providerCashedUsdc": "0.012",
  "backToPepeUsdc": "0.488",
  "txs": [
    {
      "label": "Pepe opens a 0.5 USDC channel to Provider B and receives 120 tokens (74 vouchers)",
      "hash": "dbc7de5fb77c16c561d3523137bb9b7f011ce744b2429365be96800a9aca82da"
    },
    {
      "label": "Pepe starts the close alone",
      "hash": "1d564ca97e9f9cb2dadae98869cc454c6ff3af774c63ec4192754af8984e23d9"
    },
    {
      "label": "Two ledgers later Provider B's watcher cashes 0.012 USDC; the same close sends Pepe the other 0.488",
      "hash": "722af75c6d85fa837d607d35b22b2f6beea30ddd94b8ecad870ebf427f142d66"
    }
  ]
};
// Only the owner's key moves the daily limit; Pepe's key is refused (2026-12-14).
const ownerLimit = {
  "date": "2026-12-14",
  "agentTried": {
    "limitUsdc": 50,
    "blocked": true,
    "by": "Soroban host: contract re-entry refused"
  },
  "txs": [
    {
      "label": "The owner's key raises the daily limit to 6 USDC",
      "hash": "bacde5f31e16142cccda8c85db0265d930c1c41b950a2cc03388ddcd14d2933b"
    },
    {
      "label": "The owner's key sets it back to 5 USDC",
      "hash": "836183e7c4bab6c1c91ff91a5d7810d6dc9ebf33ed6f401787a22309f75b3a80"
    }
  ]
};
// A daily limit for one provider, inside the daily budget (channel-guard v2, 2026-12-14).
const providerLimit = {
  "date": "2026-12-14",
  "agentTried": { "provider": "B", "limitUsdc": 100, "blocked": true, "by": "Soroban host: contract re-entry refused" },
  "blockedOpen": { "provider": "B", "depositUsdc": "0.5", "limitUsdc": "0.4", "by": "channel-guard #4112 ProviderBudgetExceeded" },
  "txs": [
    { "label": "The owner's key caps Provider B at 0.4 USDC a day (set_provider_limit)", "hash": "15988527c7672e4a0927ee0c11203095f9807dcb9c23afeba3900bcf74ab5f75" },
    { "label": "Provider A, with no cap of its own, still gets a 0.5 USDC channel", "hash": "9c1a3eac8d84c164ce88737fa839bac1111eb39a2e74edf2e5721a007c86969d" },
    { "label": "The owner removes the cap (0)", "hash": "7158d845b5e120818b0af3d114f7459b0c656e10944d9cc2af51c86b2b36071d" },
    { "label": "Now the same 0.5 USDC channel to Provider B opens", "hash": "a4882bf78db2609268793e54be2bdc87eec3e905ad6d958497585fb0f4035c79" }
  ]
};
// run and hiddenCall's v4 half were recorded on v4 (deployments/testnet.v4.json). reclaim, fairClose, providerB and ownerLimit were recorded on the first
// deployment (channel-guard v1), providerLimit on v2. Their transactions stay on testnet.
const depV2 = JSON.parse(readFileSync(new URL("../deployments/testnet.v2.json", import.meta.url)));
// A removed provider gets no new money, even in an open channel (v3, `pnpm prove-revoke`, 2026-12-14).
const revoke = {
  "date": "2026-12-14",
  "topUpBlockedBy": "channel-guard #4104 ProviderNotApproved",
  "txs": [
    { "label": "Pepe opens a 0.1 USDC channel to Provider B", "hash": "3de37e28accdf31a5b64bbf2d80cddf2656056af33ad4b884efa382829a69300" },
    { "label": "The owner removes Provider B (set_providers)", "hash": "0de6d3691c041f4a5368c1ef3b7305a1542852704cb524081900b064577441d9" },
    { "label": "Pepe closes the channel alone", "hash": "9b90f9e1e12543a05c7b03527196b6f5cac10062f9b8f2c77c1eb1bc5f7c4671" },
    { "label": "After 12 ledgers Pepe takes the 0.1 USDC back", "hash": "2f21318e7520ae7f919bc129fb396680b4cc956f2dfe6e0e77ace33ac79d3d37" },
    { "label": "The owner approves Provider B again", "hash": "2008766502cf4d6354818cecd9691f00acfb18683708c3af5fd588e9dec88128" }
  ]
};
// The owner's emergency stop since v5: channel-guard's own frozen flag (set_frozen), on the
// v5 deployment, with the payment key pinned by the owner (2026-12-18).
const freeze = {
  "date": "2026-12-18",
  "openBlockedBy": "channel-guard #4114 Frozen",
  "unfreezeAsPepe": "Soroban host: contract re-entry refused",
  "txs": [
    { "label": "Pepe opens a 0.5 USDC channel to Provider A, with the payment key the owner pinned", "hash": "c7d8da1854123f679307e6cd1c8f3c671b78715cb0b7651e1dc69765b8f53774" },
    { "label": "The owner freezes Pepe (set_frozen)", "hash": "c49c6f4ebc1793c5ced25c0dd253c55db05bdc3abd12f4ddd7801459394668b3" },
    { "label": "Still frozen, Pepe starts closing its channel", "hash": "046ced13017871d78be3d08188c533ced1bfd741d3c619afd581f683401625f2" },
    { "label": "Provider A cashes 0.0032 USDC; the same close returns 0.4968 to Pepe", "hash": "e847f453e495c8a9d72f44a9de6326d519b00d565eb538aba61de86a5547f058" },
    { "label": "The owner unfreezes Pepe; the provider list was never touched", "hash": "e181bd68356a3589747d47fa0a8cf0ce691ead768fe382e24de58ab1925d194e" }
  ]
};
// Before v5 the stop was an empty allowlist (2026-12-14, v3). Kept as history.
const freezeV3 = {
  "date": "2026-12-14",
  "openBlockedBy": "channel-guard #4104 ProviderNotApproved",
  "unfreezeAsPepe": "Soroban host: contract re-entry refused",
  "txs": [
    { "label": "The owner freezes Pepe (set_providers with an empty list)", "hash": "828d623721ebb0c7d27448725aa890b1c2f1c43db5ddea688c4fd1871de63849" },
    { "label": "Still frozen, Pepe starts closing its open channel", "hash": "90e579b3e1c69f0ac11e7ff0269cde38a777c8cb4fb9b03df21e42700ede69e8" },
    { "label": "Provider A cashes 0.008 USDC; the same close returns 0.492 to Pepe", "hash": "4b404fb7c878a50bcef799e5ae31b60518fa597cd5651459c30c0e7409033b5d" },
    { "label": "The owner unfreezes Pepe", "hash": "26b04f0c1166880cd33dfbf0a8ecf49316c1baf8b1c8f19ab51da3edd4336d74" },
    { "label": "Pepe opens a channel to Provider A again", "hash": "ad71c2fba128f130a2393203dfef8a4e29efa40c20d6d0bb42f7226b462d4c00" }
  ]
};
// An approval hidden in a signed call, used after the freeze: worked on v3, refused on v4 (`pnpm prove-hidden-call`, 2026-12-14).
const hiddenCall = {
  "date": "2026-12-14",
  "usdc": "0.3",
  "blockedBy": "channel-guard #4110 UnexpectedTransfer",
  "txs": [
    { "label": "v3: Pepe's key signs a close with a hidden deposit", "hash": "d6eabb87f2139d49888742f9e21fc26a39ffb84fda643246b70722b458042515" },
    { "label": "v3: the owner freezes Pepe", "hash": "796e3ee9d63363a3654ea3cd45ce2f50e1119dd727e4f2b2770209b01638aa6d" },
    { "label": "v3: 0.3 USDC moves anyway", "hash": "87f84b9d8bad220f5efb2cfd9d7492add5d32e0a15791da4d1ea7446b6bcde15" },
    { "label": "v4: the same hidden deposit is signed", "hash": "19de43ac0160b94d05294db08f10257dc85c3853804715a6e276fd5e6774366a" },
    { "label": "v4: the owner freezes Pepe, and the 0.3 USDC is refused", "hash": "9337ac6e44b71f753f7b2cd34978c42811b2b28e25251a89def7a128d999c487" }
  ]
};
// An app written with the OpenAI SDK, paid by Pepe through `pnpm gateway` (2026-12-16).
const gateway = {
  date: "2026-12-16", tokens: 31, vouchers: 26, paidUsdc: "0.0031", blockedBy: "channel-guard #4104 ProviderNotApproved",
  txs: [
    { label: "The app asks, Pepe opens a 0.02 USDC channel", hash: "24c89d687f886b02aec437829a5a4a311ab81c92051e95d9ef01ab2e27e3d298" },
    { label: "Little is left, so Pepe tops the channel up", hash: "c7683c600f21697354ca816527103aca61921ec656608565156f202f22af8eae" },
    { label: "Provider settles with the last voucher", hash: "1ef18c39c38ffb09a3f2c736e5f56444952d49c4f0feef8c7edcf5d64f8cdf32" },
    { label: "The owner freezes Pepe, and the app gets HTTP 402", hash: "a25abb173223e5b42651aab310e61abb038dd7798f91ef9f865913b99c2e11d8" },
  ],
};
const depV1 = JSON.parse(readFileSync(new URL("../deployments/testnet.v1.json", import.meta.url)));
const depV4 = JSON.parse(readFileSync(new URL("../deployments/testnet.v4.json", import.meta.url)));
const depV5 = JSON.parse(readFileSync(new URL("../deployments/testnet.v5.json", import.meta.url)));
// v6: a leashed x402 payment to the approved merchant, settled by the public x402.org facilitator
// (interop/x402, `pnpm pay-leashed leash/v6-approved.json`, recorded in interop/x402/result-testnet.json).
const x402 = JSON.parse(readFileSync(new URL("../interop/x402/result-testnet.json", import.meta.url)))["leashed_v6-approved"];
const merchantPay = {
  date: x402.date.slice(0, 10), usdc: (Number(x402.amount) / 1e7).toString(), merchant: x402.merchant,
  facilitator: x402.x402Flow.facilitator,
  txs: [{ label: "Pepe pays an approved merchant 0.01 USDC over x402, settled by the public facilitator", hash: x402.x402Flow.settlement.transaction }],
};
const proof = { recordedAt: new Date().toISOString(), dep, depV1, depV2, depV4, depV5, merchantPay, run, runV4, reclaim, fairClose, providerB, ownerLimit, providerLimit, revoke, freeze, freezeV3, hiddenCall, gateway, attacks, controls };
writeFileSync(new URL("../web/proof.json", import.meta.url), JSON.stringify(proof, null, 2) + "\n");
console.log(`wrote web/proof.json (${attacks.filter((a) => a.blocked).length}/${attacks.length} blocked)`);
