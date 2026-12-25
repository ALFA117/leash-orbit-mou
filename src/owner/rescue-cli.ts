/**
 * `pnpm rescue [channel C... ...] [--yes]`: the agent's key is stolen. Freezes Pepe, removes the
 * agent's rule from its account and takes the money back from its channels, with the owner's key
 * only (see rescue.ts). Without --yes it signs and simulates, and sends nothing.
 */
import { join } from "node:path";
import { runCli } from "../lib/cli.ts";
import { dataDir, loadDeployment } from "../lib/config.ts";
import { feePayerFunded, feePayerProblem, fundHint, loadOwner } from "./owner.ts";
import { parseRescueArgs, RESCUE_USAGE, rescue } from "./rescue.ts";

const argv = process.argv.slice(2);
if (argv.some((a) => a === "help" || a === "--help" || a === "-h")) {
  console.log(RESCUE_USAGE);
  process.exit(0);
}
let args: ReturnType<typeof parseRescueArgs>;
try {
  args = parseRescueArgs(argv);
} catch (e) {
  console.error(`rescue: ${(e as Error).message}\n\n${RESCUE_USAGE}`);
  process.exit(2);
}

await runCli(
  "rescue",
  async () => {
    const o = loadOwner({ dryRun: !args.yes });
    const problem = await feePayerProblem(o);
    if (problem) {
      console.error(`rescue: ${problem}`);
      return 1;
    }
    const { problems } = await rescue(o, { bookFile: join(dataDir(), "pepe-channels.json"), channels: args.channels });
    if (!args.yes && !(await feePayerFunded(o))) console.log(fundHint(o));
    return problems.length ? 1 : 0;
  },
  { guard: () => loadDeployment().channelGuard },
);
