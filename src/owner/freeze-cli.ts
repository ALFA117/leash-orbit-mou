/** `pnpm freeze` / `pnpm unfreeze`: the owner's emergency stop, with the owner's key only (same as `pnpm owner freeze|unfreeze`). */
import { explain } from "../lib/explain.ts";
import { loadOwner, setFrozen } from "./owner.ts";

const on = process.argv[2] !== "off";
const dryRun = process.argv.includes("--dry-run");
const o = loadOwner({ dryRun });
try {
  const r = await setFrozen(o, on);
  if (!r.tx) console.log(r.what);
  else if (dryRun) console.log(`dry run: ${r.what}. The simulation accepted it; nothing was sent.`);
  else console.log(`${on ? "frozen" : "unfrozen"} by the owner in ${r.tx.hash}`);
  if (r.note) console.log(r.note);
} catch (e) {
  const { by, detail } = explain(e, o.dep.channelGuard);
  console.error(`${on ? "freeze" : "unfreeze"}: ${by}: ${detail}`);
  process.exit(1);
}
