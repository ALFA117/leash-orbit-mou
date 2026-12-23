/**
 * The owner's emergency stop: channel-guard's own `frozen` flag (since v5). While it
 * is set, Pepe's key can neither open a channel nor add money to one. Closing a
 * channel and taking the money back still work. The provider list, every limit and
 * today's spend are untouched, so unfreezing puts things back exactly as they were,
 * and approving a provider while frozen does not unfreeze anything.
 *
 * What it does not stop: vouchers for money already inside an open channel. Close
 * the channel (`pnpm reclaim`) to get that money back.
 */
import { Address, xdr } from "@stellar/stellar-sdk";
import type { Deployment } from "../lib/config.ts";
import type { Soroban, SmartAccountAuth, TxResult } from "../lib/soroban.ts";

/** What freezing needs: the owner's key and a way to call the chain. Both `Actors` (the demo) and `OwnerActors` (pnpm run owner) have it. */
export interface FreezeActors {
  dep: Pick<Deployment, "channelGuard" | "pepeAccount" | "agentRuleId">;
  sb: Pick<Soroban, "read" | "invoke">;
  owner: SmartAccountAuth;
}

const rule = (a: FreezeActors) => xdr.ScVal.scvU32(a.dep.agentRuleId);
const account = (a: FreezeActors) => new Address(a.dep.pepeAccount).toScVal();

export async function isFrozen(a: Pick<FreezeActors, "sb" | "dep">): Promise<boolean> {
  return Boolean(await a.sb.read(a.dep.channelGuard, "frozen", xdr.ScVal.scvU32(a.dep.agentRuleId), new Address(a.dep.pepeAccount).toScVal()));
}

function setFrozen(a: FreezeActors, on: boolean, auth: SmartAccountAuth): Promise<TxResult> {
  return a.sb.invoke(a.dep.channelGuard, "set_frozen", [xdr.ScVal.scvBool(on), rule(a), account(a)], auth);
}

/** Returns undefined when the account is already frozen. */
export async function freeze(a: FreezeActors): Promise<TxResult | undefined> {
  if (await isFrozen(a)) return undefined;
  return setFrozen(a, true, a.owner);
}

/** Returns undefined when the account is not frozen. `auth` is Pepe's only to show it being refused. */
export async function unfreeze(a: FreezeActors, auth: SmartAccountAuth = a.owner): Promise<TxResult | undefined> {
  if (!(await isFrozen(a))) return undefined;
  return setFrozen(a, false, auth);
}
