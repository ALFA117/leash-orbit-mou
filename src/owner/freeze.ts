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
import type { Actors } from "../lib/actors.ts";
import type { SmartAccountAuth, TxResult } from "../lib/soroban.ts";

const rule = (a: Actors) => xdr.ScVal.scvU32(a.dep.agentRuleId);
const account = (a: Actors) => new Address(a.dep.pepeAccount).toScVal();

export async function isFrozen(a: Pick<Actors, "sb" | "dep">): Promise<boolean> {
  return Boolean(await a.sb.read(a.dep.channelGuard, "frozen", xdr.ScVal.scvU32(a.dep.agentRuleId), new Address(a.dep.pepeAccount).toScVal()));
}

function setFrozen(a: Actors, on: boolean, auth: SmartAccountAuth): Promise<TxResult> {
  return a.sb.invoke(a.dep.channelGuard, "set_frozen", [xdr.ScVal.scvBool(on), rule(a), account(a)], auth);
}

/** Returns undefined when the account is already frozen. */
export async function freeze(a: Actors): Promise<TxResult | undefined> {
  if (await isFrozen(a)) return undefined;
  return setFrozen(a, true, a.owner);
}

/** Returns undefined when the account is not frozen. `auth` is Pepe's only to show it being refused. */
export async function unfreeze(a: Actors, auth: SmartAccountAuth = a.owner): Promise<TxResult | undefined> {
  if (!(await isFrozen(a))) return undefined;
  return setFrozen(a, false, auth);
}
