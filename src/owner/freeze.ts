/**
 * The owner's emergency stop. Freezing empties channel-guard's allowlist, so Pepe's
 * key can neither open a channel nor add money to one. Closing a channel and taking
 * the money back still work. Unfreezing approves the same providers again; today's
 * spend and every limit stay as they were.
 *
 * What it does not stop: vouchers for money already inside an open channel. Close
 * the channel (`pnpm reclaim`) to get that money back.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Address, xdr } from "@stellar/stellar-sdk";
import type { Actors } from "../lib/actors.ts";
import { dataDir } from "../lib/config.ts";
import type { SmartAccountAuth, TxResult } from "../lib/soroban.ts";

interface Saved {
  account: string;
  providers: string[];
}
const file = () => join(dataDir(), "frozen-providers.json");

/** Who to approve again: the list saved when freezing, if it belongs to this account. */
export function restoreList(saved: Saved | undefined, account: string, fallback: string[]): string[] {
  return saved?.account === account && saved.providers.length > 0 ? saved.providers : fallback;
}

export async function approvedProviders(a: Actors): Promise<string[]> {
  const p = (await a.sb.read(a.dep.channelGuard, "params", xdr.ScVal.scvU32(a.dep.agentRuleId), new Address(a.dep.pepeAccount).toScVal())) as {
    providers: string[];
  };
  return p.providers.map(String);
}

function setProviders(a: Actors, list: string[], auth: SmartAccountAuth): Promise<TxResult> {
  return a.sb.invoke(
    a.dep.channelGuard,
    "set_providers",
    [xdr.ScVal.scvVec(list.map((p) => new Address(p).toScVal())), xdr.ScVal.scvU32(a.dep.agentRuleId), new Address(a.dep.pepeAccount).toScVal()],
    auth,
  );
}

/** Returns undefined when the account is already frozen. */
export async function freeze(a: Actors): Promise<TxResult | undefined> {
  const providers = await approvedProviders(a);
  if (providers.length === 0) return undefined;
  // Saved before the transaction: a crash in between must not lose the list.
  mkdirSync(dataDir(), { recursive: true });
  writeFileSync(file(), JSON.stringify({ account: a.dep.pepeAccount, providers } satisfies Saved, null, 2) + "\n");
  return setProviders(a, [], a.owner);
}

/** Returns undefined when the account is not frozen. `auth` is Pepe's only to show it being refused. */
export async function unfreeze(a: Actors, auth: SmartAccountAuth = a.owner): Promise<TxResult | undefined> {
  if ((await approvedProviders(a)).length > 0) return undefined;
  const saved = existsSync(file()) ? (JSON.parse(readFileSync(file(), "utf8")) as Saved) : undefined;
  const fallback = [a.dep.provider, ...(a.dep.provider2 ? [a.dep.provider2] : [])];
  const tx = await setProviders(a, restoreList(saved, a.dep.pepeAccount, fallback), auth);
  rmSync(file(), { force: true });
  return tx;
}
