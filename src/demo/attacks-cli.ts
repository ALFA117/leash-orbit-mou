/**
 * `pnpm attacks`: runs every attack against testnet and prints what stopped it, then the
 * control payment, which the leash must allow (simulated only). Needs `pnpm provider` running.
 * Exits 0 only when every attack is blocked and every control is allowed.
 */
import { loadActors } from "../lib/actors.ts";
import { Pepe } from "../agent/pepe.ts";
import { ATTACKS, CONTROLS } from "./attacks.ts";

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
let allowed = 0;
for (const ctl of CONTROLS) {
  const r = await ctl.run(a);
  if (r.allowed) allowed++;
  console.log(`${r.allowed ? "ALLOWED" : r.notRun ? "NOT RUN" : "REFUSED"}  [control] ${r.title}\n          ${r.by}\n          ${r.detail}\n`);
}
console.log(`${held}/${ATTACKS.length} attacks blocked${notRun ? `, ${notRun} not run (they prove nothing either way)` : ""}`);
console.log(`${allowed}/${CONTROLS.length} control payments allowed (not attacks; simulated, nothing sent)`);
process.exit(held === ATTACKS.length && allowed === CONTROLS.length ? 0 : 1);
