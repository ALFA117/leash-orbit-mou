/**
 * `pnpm prove-revoke`: removing a provider also stops new money into channels that
 * are already open with it, and never traps what is inside. On testnet:
 *
 * 1. Pepe opens a 0.1 USDC channel to the second provider.
 * 2. The owner removes that provider from channel-guard.
 * 3. Pepe's key tries to top the channel up: refused with #4104.
 * 4. Pepe closes the channel alone, waits 12 ledgers and takes the 0.1 USDC back.
 * 5. The owner approves the provider again (also when a step above fails).
 *
 * Uses 0.1 USDC of today's budget. Prints one JSON object with the transactions.
 */
import { Address, xdr } from "@stellar/stellar-sdk";
import { closeStart, openChannel, readChannel, refund, topUp } from "../lib/channel.ts";
import { loadActors } from "../lib/actors.ts";
import { loadOrExit } from "../lib/cli.ts";
import { explain } from "../lib/explain.ts";

const a = loadOrExit("prove-revoke", loadActors);
const target = a.dep.provider2;
if (!target) throw new Error("no second provider: run `pnpm approve-provider` first");

const rule = xdr.ScVal.scvU32(a.dep.agentRuleId);
const account = new Address(a.dep.pepeAccount).toScVal();
const approved = ((await a.sb.read(a.dep.channelGuard, "params", rule, account)) as { providers: string[] }).providers.map(String);
if (!approved.includes(target)) throw new Error("the second provider is not approved: run `pnpm approve-provider` first");
const setProviders = (list: string[]) =>
  a.sb.invoke(a.dep.channelGuard, "set_providers", [xdr.ScVal.scvVec(list.map((p) => new Address(p).toScVal())), rule, account], a.owner);

const { channel, tx: open } = await openChannel(a.sb, a.agent, {
  provider: target,
  amount: 1_000_000n,
  refundWaitingPeriod: 12,
  commitment: a.commitment,
});
console.error(`· opened ${channel}`);

let by = "";
let removeTx = "";
let closeTx = "";
let refundTx = "";
let restored = "";
try {
  // Inside the try: if it lands but its answer is lost, the owner still approves the provider again.
  removeTx = (await setProviders(approved.filter((p) => p !== target))).hash;
  console.error("· the owner removed the provider");
  try {
    await topUp(a.sb, a.agent, channel, 1_000_000n);
    throw new Error("LEAKED: the top-up went through");
  } catch (e) {
    by = explain(e, a.dep.channelGuard).by;
    if (!by.includes("#4104")) throw e;
  }
  console.error(`· top-up refused: ${by}`);
  closeTx = (await closeStart(a.sb, a.agent, channel)).hash;
  const until = (await readChannel(a.sb, channel)).closeEffectiveAt!;
  while ((await a.sb.server.getLatestLedger()).sequence <= until) await new Promise((r) => setTimeout(r, 3000));
  refundTx = (await refund(a.sb, a.agent, channel)).hash;
  if ((await readChannel(a.sb, channel)).balance !== 0n) throw new Error("the channel still holds money");
  console.error("· Pepe took the money back");
} finally {
  if (!refundTx) console.error(`· channel ${channel} may still hold 0.1 USDC: Pepe's close or refund did not finish`);
  restored = (await setProviders(approved)).hash;
  console.error("· the owner approved the provider again");
}
console.log(JSON.stringify({ channel, openTx: open.hash, removeTx, topUpBlockedBy: by, closeTx, refundTx, restoreTx: restored }, null, 2));
