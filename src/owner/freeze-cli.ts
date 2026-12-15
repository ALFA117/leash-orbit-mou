/** `pnpm freeze` / `pnpm unfreeze`: the owner's emergency stop, without the demo page. */
import { loadActors } from "../lib/actors.ts";
import { freeze, unfreeze } from "./freeze.ts";

const a = loadActors();
if (process.argv[2] === "off") {
  const tx = await unfreeze(a);
  console.log(tx ? `unfrozen by the owner in ${tx.hash}` : "Pepe is not frozen");
} else {
  const tx = await freeze(a);
  console.log(tx ? `frozen by the owner in ${tx.hash}` : "Pepe is already frozen");
  console.log("Money already in an open channel stays spendable until the channel closes: run `pnpm reclaim`.");
}
