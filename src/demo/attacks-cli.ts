/**
 * `pnpm attacks`: runs every attack against testnet and prints what stopped it, then the
 * control payment, which the leash must allow (simulated only). Needs `pnpm provider` running.
 * Exits 0 only when every attack is blocked and every control is allowed. An attack or control
 * this deployment cannot run (no merchant approved) is reported and does not fail the run.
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
let notApplicable = 0;
for (const atk of ATTACKS) {
  const r = await atk.run(a, ctx);
  if (r.unpaid) pepe.acknowledge(c.provider, BigInt(r.unpaid));
  if (r.blocked) held++;
  if (r.notRun) notRun++;
  if (r.notApplicable) notApplicable++;
  console.log(`${r.blocked ? "BLOCKED" : r.otherRefusal ? "OTHER REFUSAL" : r.notRun ? "NOT RUN" : "NOT BLOCKED"}  [${r.who}] ${r.title}\n          by ${r.by}\n          ${r.detail}\n`);
}
let allowed = 0;
let ctlNotApplicable = 0;
for (const ctl of CONTROLS) {
  const r = await ctl.run(a);
  if (r.allowed) allowed++;
  if (r.notApplicable) ctlNotApplicable++;
  console.log(`${r.allowed ? "ALLOWED" : r.notRun ? "NOT RUN" : "REFUSED"}  [control] ${r.title}\n          ${r.by}\n          ${r.detail}\n`);
}
console.log(`${held}/${ATTACKS.length} attacks blocked${notRun ? `, ${notRun} not run (they prove nothing either way)` : ""}`);
if (notApplicable) console.log(`${notApplicable} of the not run need an approved merchant, which this deployment does not have`);
console.log(`${allowed}/${CONTROLS.length} control payments allowed (not attacks; simulated, not submitted)${ctlNotApplicable ? `, ${ctlNotApplicable} not run (no merchant approved)` : ""}`);
const attacksOk = held + notApplicable === ATTACKS.length;
const controlsOk = allowed + ctlNotApplicable === CONTROLS.length;
process.exit(attacksOk && controlsOk ? 0 : 1);
