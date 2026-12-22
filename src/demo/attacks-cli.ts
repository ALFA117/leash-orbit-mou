/** `pnpm attacks`: runs every attack against testnet and prints what stopped it. Needs `pnpm provider` running. */
import { loadActors } from "../lib/actors.ts";
import { Pepe } from "../agent/pepe.ts";
import { ATTACKS } from "./attacks.ts";

const a = loadActors();
const pepe = new Pepe(a);
await pepe.reconcile(undefined, (s) => console.log(`· ${s}`));
const c = await pepe.ensureChannel(5_000_000n, undefined, (s) => console.log(`· ${s}`));
const ctx = { channel: c.channel, providerUrl: process.env.PROVIDER_URL ?? "ws://localhost:8787" };
let held = 0;
let notRun = 0;
for (const atk of ATTACKS) {
  const r = await atk.run(a, ctx);
  if (r.unpaid) pepe.acknowledge(c.provider, BigInt(r.unpaid));
  if (r.blocked) held++;
  if (r.notRun) notRun++;
  console.log(`${r.blocked ? "BLOCKED" : r.notRun ? "NOT RUN" : "NOT BLOCKED"}  [${r.who}] ${r.title}\n          by ${r.by}\n          ${r.detail}\n`);
}
console.log(`${held}/${ATTACKS.length} attacks blocked${notRun ? `, ${notRun} not run (they prove nothing either way)` : ""}`);
process.exit(held === ATTACKS.length ? 0 : 1);
