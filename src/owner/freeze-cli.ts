/**
 * `pnpm freeze` / `pnpm unfreeze`: the owner's emergency stop, with the owner's key only (same as
 * `pnpm run owner freeze|unfreeze`). `--dry-run` signs and simulates, and sends nothing. Without it,
 * the fee payer must exist: if not, it says how to fund it before any chain call.
 */
import { verboseStack } from "../lib/cli.ts";
import { explain } from "../lib/explain.ts";
import { feePayerProblem, loadOwner, type OwnerActors, setFrozen } from "./owner.ts";

const args = process.argv.slice(2).filter((x) => x !== "--");
const on = args[0] !== "off";
const dryRun = args.includes("--dry-run");
const name = on ? "freeze" : "unfreeze";
// A mistyped --dry-run must not freeze or unfreeze for real.
const unknown = args.slice(args[0] === "on" || args[0] === "off" ? 1 : 0).find((x) => x !== "--dry-run");
if (unknown !== undefined) {
  console.error(`${name}: unknown argument ${unknown}; it takes only --dry-run`);
  process.exit(2);
}
let o: OwnerActors | undefined;
try {
  o = loadOwner({ dryRun });
  const problem = await feePayerProblem(o);
  if (problem) {
    console.error(`${name}: ${problem}`);
    process.exit(1);
  }
  const r = await setFrozen(o, on);
  if (!r.tx) console.log(r.what);
  else if (dryRun) console.log(`dry run: ${r.what}. The simulation accepted it; nothing was sent.`);
  else console.log(`${on ? "frozen" : "unfrozen"} by the owner in ${r.tx.hash}`);
  if (r.note) console.log(r.note);
} catch (e) {
  const { by, detail } = explain(e, o?.dep.channelGuard ?? "");
  console.error(`${name}: ${by}: ${detail}`);
  verboseStack(e);
  process.exit(1);
}
