/**
 * `pnpm prove-hidden-call`: the attack that channel-guard v4 closes, with real keys on testnet.
 *
 * `__check_auth` receives every call the agent signed, even calls the transaction never makes.
 * A thief with Pepe's key signs a harmless `close_start` with a hidden `top_up` under it. The
 * policy approves that deposit. Then the owner freezes Pepe, and the thief uses the saved
 * approval to move the money anyway. v3 let it through. v4 approvals die with their ledger.
 * v6 refuses the thief's signature itself (#4110), so there is nothing to freeze.
 *
 * It always unfreezes Pepe at the end and closes the channels it opened.
 */
import { nativeToScVal } from "@stellar/stellar-sdk";
import { loadActors } from "../lib/actors.ts";
import { loadOrExit } from "../lib/cli.ts";
import { closeStart, directTransfer, openChannel, readChannel, refund } from "../lib/channel.ts";
import { explain } from "../lib/explain.ts";
import { freeze, unfreeze } from "./freeze.ts";

const a = loadOrExit("prove-hidden-call", loadActors);
const USDC = (n: number) => BigInt(Math.round(n * 1e7));
const open = async (label: string) => {
  const r = await openChannel(a.sb, a.agent, { provider: a.dep.provider, amount: USDC(0.1), refundWaitingPeriod: 12, commitment: a.commitment });
  console.log(`open ${label}        ${r.tx.hash}`);
  return r.channel;
};
const ledger = async () => (await a.sb.server.getLatestLedger()).sequence;
const waitFor = async (n: number) => {
  while ((await ledger()) < n) await new Promise((r) => setTimeout(r, 2000));
};

console.log(`channel-guard ${a.dep.channelGuard}`);
const opened: string[] = [];
let blocked = false;
try {
  const target = await open("A");
  opened.push(target);
  const decoy = await open("B");
  opened.push(decoy);

  const hidden = await a.sb.authTree(target, "top_up", [nativeToScVal(USDC(0.3), { type: "i128" })]);
  hidden.subInvocations.length = 0;
  let armed = true;
  try {
    const tx = await a.sb.invoke(decoy, "close_start", [], a.agent, [], (entry) => void entry.rootInvocation.subInvocations.push(hidden));
    console.log(`close_start B with a hidden top_up of 0.3 USDC to A  ${tx.hash}`);
  } catch (e) {
    // Since v6 Pepe's account refuses the whole signature: an approval would still be pending (#4110).
    const { by } = explain(e, a.dep.channelGuard);
    if (!by.includes("#4110")) throw e;
    armed = false;
    blocked = true;
    console.log(`BLOCKED when the thief signs: the hidden top_up is refused by ${by}`);
  }
  if (armed) {
    const frozen = await freeze(a);
    console.log(`owner freezes  ${frozen?.hash}`);
    try {
      await waitFor((await ledger()) + 1);
      const tx = await directTransfer(a.sb, a.agent, target, USDC(0.3));
      console.log(`NOT BLOCKED: 0.3 USDC moved while frozen  ${tx.hash}`);
    } catch (e) {
      blocked = true;
      console.log(`BLOCKED while frozen by ${explain(e, a.dep.channelGuard).by}`);
    } finally {
      const back = await unfreeze(a);
      console.log(`owner unfreezes ${back?.hash}`);
    }
  }
} finally {
  // Pepe's book does not know these channels, so pnpm reclaim would not find them.
  for (const c of opened) if ((await readChannel(a.sb, c)).closeEffectiveAt === undefined) await closeStart(a.sb, a.agent, c);
  for (const c of opened) {
    await waitFor((await readChannel(a.sb, c)).closeEffectiveAt! + 1);
    console.log(`refund          ${(await refund(a.sb, a.agent, c)).hash}`);
  }
}
process.exit(blocked ? 0 : 1);
