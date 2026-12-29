/**
 * `pnpm attacks`: runs every attack against testnet and prints what stopped it, then the
 * control payment, which the leash must allow (simulated only). Needs `pnpm provider` running.
 * Exits 0 only when every attack is blocked and every control is allowed. An attack or control
 * this deployment cannot run (no merchant approved, e.g. deployed with MERCHANTS=none) is reported
 * as needing an approved merchant and does not fail the run.
 * PROVIDER_URL defaults to ws://localhost:${PORT:-8787}. It checks that the provider answers before
 * it opens a channel: with no provider it exits 1 and sends nothing. A setup error (no keys, a
 * refusal while opening the channel) prints one named line; VERBOSE=1 adds the stack.
 */
import { type Actors, loadActors } from "../lib/actors.ts";
import { Pepe } from "../agent/pepe.ts";
import { checkProvider, providerUrl, runCli } from "../lib/cli.ts";
import { loadDeployment } from "../lib/config.ts";
import { inputPriceFromEnv, priceFromEnv } from "../lib/price.ts";
import { ATTACK_MAX_TOKENS, ATTACK_PROMPT, ATTACKS, allAsExpected, answerNeeds, CONTROLS, NEEDS_MERCHANT, withLiveRules, type AttackResult, type ControlResult } from "./attacks.ts";

await runCli("attacks", main, { guard: () => loadDeployment().channelGuard });

async function main(): Promise<number> {
  const url = providerUrl();
  const said = await checkProvider(url);
  const a: Actors = loadActors();
  a.dep = await withLiveRules(a);
  const pepe = new Pepe(a, priceFromEnv("MAX_PRICE_PER_TOKEN"), inputPriceFromEnv("MAX_INPUT_PRICE_PER_TOKEN"));
  // Before the channel: a wrong address or price must not lock a deposit.
  pepe.checkAnnounced(said);
  await pepe.reconcile(undefined, (s) => console.log(`· ${s}`));
  const c = await pepe.ensureChannel(5_000_000n, undefined, (s) => console.log(`· ${s}`), answerNeeds(pepe, ATTACK_PROMPT, ATTACK_MAX_TOKENS));
  const ctx = { channel: c.channel, providerUrl: url };
  const attacks: AttackResult[] = [];
  const controls: ControlResult[] = [];
  let held = 0;
  let notRun = 0;
  let notApplicable = 0;
  for (const atk of ATTACKS) {
    const r = await atk.run(a, ctx);
    attacks.push(r);
    if (r.unpaid) pepe.acknowledge(c.provider, BigInt(r.unpaid));
    if (r.blocked) held++;
    if (r.notRun) notRun++;
    if (r.notApplicable) notApplicable++;
    console.log(`${r.blocked ? "BLOCKED" : r.otherRefusal ? "OTHER REFUSAL" : r.notApplicable ? "NOT RUN (no merchant)" : r.notRun ? "NOT RUN" : "NOT BLOCKED"}  [${r.who}] ${r.title}${r.notRun && !r.otherRefusal ? "" : `\n          by ${r.by}`}\n          ${r.detail}\n`);
  }
  let allowed = 0;
  let ctlNotApplicable = 0;
  for (const ctl of CONTROLS) {
    const r = await ctl.run(a);
    controls.push(r);
    if (r.allowed) allowed++;
    if (r.notApplicable) ctlNotApplicable++;
    console.log(`${r.allowed ? "ALLOWED" : r.notApplicable ? "NOT RUN (no merchant)" : r.notRun ? "NOT RUN" : "REFUSED"}  [control] ${r.title}${r.notRun ? "" : `\n          ${r.by}`}\n          ${r.detail}\n`);
  }
  console.log(`${held}/${ATTACKS.length} attacks blocked${notRun ? `, ${notRun} not run (they prove nothing either way)` : ""}`);
  if (notApplicable) console.log(`${notApplicable} of the not run ${notApplicable === 1 ? "needs" : "need"} an approved merchant: running again will not help; deploy with MERCHANTS`);
  if (notRun > notApplicable) console.log(`${notRun - notApplicable} not run for another reason (busy or unreachable): try them again`);
  console.log(`${allowed}/${CONTROLS.length} control payments allowed (not attacks; simulated, not submitted)${ctlNotApplicable ? `, ${ctlNotApplicable} not run: ${NEEDS_MERCHANT}` : ""}`);
  return allAsExpected(attacks, controls) ? 0 : 1;
}
