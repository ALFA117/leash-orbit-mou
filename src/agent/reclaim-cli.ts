/**
 * `pnpm reclaim`: the provider vanished. Pepe closes its channel alone and takes
 * back whatever the provider did not cash during the refund waiting period.
 * Every channel Pepe has that is not closed yet is reclaimed, whichever provider it pays.
 * Errors print one named line; VERBOSE=1 adds the stack.
 */
import { loadAgent } from "../lib/actors.ts";
import { runCli } from "../lib/cli.ts";
import { loadDeployment } from "../lib/config.ts";
import { Pepe } from "./pepe.ts";
import { reclaimAll } from "./reclaim-all.ts";

await runCli(
  "reclaim",
  async () => {
    const pepe = new Pepe(loadAgent());
    await reclaimAll(pepe);
  },
  { guard: () => loadDeployment().channelGuard },
);
