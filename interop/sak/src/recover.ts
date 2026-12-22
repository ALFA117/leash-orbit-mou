/**
 * Getting the money back: the agent closes and refunds a channel it opened
 * (both allowed by channel-guard for the rule's own channels), and the owner
 * can sweep the wallet. Used by demo.ts (always, even when a check fails) and
 * by recover.ts (for a run that stopped half way).
 */
import { Address, nativeToScVal, type Keypair, type rpc } from "@stellar/stellar-sdk";
import type { SelectedSigner, SmartAccountKit } from "smart-account-kit";
import { readContract, sleep, usdc } from "./chain.ts";
import { buildCall, sakSubmit, type Submitted } from "./submit.ts";
import type { GuardTarget } from "./target.ts";

export interface RecoverContext {
  kit: SmartAccountKit;
  server: rpc.Server;
  target: GuardTarget;
  feePayer: Keypair;
  wallet: string;
  log: (msg: string) => void;
}

export async function tokenBalance(server: rpc.Server, target: GuardTarget, holder: string): Promise<bigint> {
  return BigInt((await readContract(server, target.networkPassphrase, target.usdc, "balance", new Address(holder).toScVal())) as bigint);
}

/**
 * Returns a channel's balance to the wallet as the agent: close_start, wait the
 * channel's refund period, refund. With `tryRefundFirst`, a channel whose close
 * is already effective is refunded at once. Does nothing for an empty channel.
 */
export async function recoverChannel(
  ctx: RecoverContext,
  channel: string,
  agent: SelectedSigner,
  agentRule: number,
  tryRefundFirst = false,
): Promise<{ closeStart?: Submitted; refund?: Submitted }> {
  const { kit, server, target, feePayer, log } = ctx;
  const held = await tokenBalance(server, target, channel);
  if (held === 0n) {
    log(`  channel ${channel} holds nothing; no recovery needed`);
    return {};
  }
  const refund = () => buildCall(target, feePayer, channel, "refund", []).then((tx) => sakSubmit(kit, server, tx, agent, agentRule, false));
  if (tryRefundFirst) {
    try {
      return { refund: await refund() };
    } catch {
      log("  the channel is not closed yet (or its wait has not passed); starting the close");
    }
  }
  const closeStart = await sakSubmit(kit, server, await buildCall(target, feePayer, channel, "close_start", []), agent, agentRule, false);
  log(`  tx ${closeStart.hash}  (agent: channel.close_start)`);
  const wait = Number(await readContract(server, target.networkPassphrase, channel, "refund_waiting_period"));
  const refundAt = closeStart.ledger + wait + 1;
  log(`  waiting for ledger ${refundAt} to refund ${usdc(held)} USDC`);
  while ((await server.getLatestLedger()).sequence < refundAt) await sleep(2000);
  for (let attempt = 0; ; attempt++) {
    try {
      const refunded = await refund();
      log(`  tx ${refunded.hash}  (agent: channel.refund)`);
      return { closeStart, refund: refunded };
    } catch (e) {
      if (attempt === 4) throw e;
      log(`  refund not ready yet (${(e as Error).message.slice(0, 80)}), retrying`);
      await sleep(6000);
    }
  }
}

/** The owner (rule 0) moves the wallet's whole token balance to the fee payer. Undefined when it is empty. */
export async function sweepWallet(ctx: RecoverContext, owner: SelectedSigner, ownerRule: number): Promise<(Submitted & { amount: bigint }) | undefined> {
  const { kit, server, target, feePayer, wallet } = ctx;
  const amount = await tokenBalance(server, target, wallet);
  if (amount === 0n) return undefined;
  const tx = await buildCall(target, feePayer, target.usdc, "transfer", [
    new Address(wallet).toScVal(),
    new Address(feePayer.publicKey()).toScVal(),
    nativeToScVal(amount, { type: "i128" }),
  ]);
  return { ...(await sakSubmit(kit, server, tx, owner, ownerRule, false)), amount };
}
