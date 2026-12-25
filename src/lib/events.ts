/** Reading a contract's past events from the RPC, which scans a window of ledgers per request. */
import { Address, type rpc, scValToNative, xdr } from "@stellar/stellar-sdk";

/** The ledger an RPC getEvents cursor points at: the top 32 bits of its first part (TOID). */
export function cursorLedger(cursor: string): number {
  const toid = cursor.split("-")[0];
  return toid && /^\d+$/.test(toid) ? Number(BigInt(toid) >> 32n) : 0;
}

/**
 * Whether a getEvents scan is done. RPC scans a window of ledgers per request (10,000 on testnet),
 * so a short or empty page is not the end on its own: the cursor must also have reached the latest ledger.
 */
export function scanFinished(page: { events: unknown[]; cursor: string; latestLedger: number }, limit: number): boolean {
  return page.events.length < limit && cursorLedger(page.cursor) >= page.latestLedger;
}

const LIMIT = 200;

/**
 * Every channel `guard` approved for `account`, under any rule, from its `channel_approved` events.
 * The RPC keeps events for some days only: `since` is the first ledger it still has.
 */
export async function approvedChannels(server: Pick<rpc.Server, "getHealth" | "getEvents">, guard: string, account: string): Promise<{ since: number; channels: string[] }> {
  const topics = [[xdr.ScVal.scvSymbol("channel_approved").toXDR("base64"), new Address(account).toScVal().toXDR("base64"), "*"]];
  const filters = [{ type: "contract" as const, contractIds: [guard], topics }];
  // The oldest ledger may be dropped before the next request reaches the RPC.
  const { oldestLedger, latestLedger } = await server.getHealth();
  const since = Math.min(oldestLedger + 10, latestLedger);
  const channels = new Set<string>();
  let page = await server.getEvents({ startLedger: since, filters, limit: LIMIT });
  for (;;) {
    for (const e of page.events) {
      const { channel } = scValToNative(e.value) as { channel?: unknown };
      if (channel) channels.add(String(channel));
    }
    if (scanFinished(page, LIMIT)) return { since, channels: [...channels] };
    page = await server.getEvents({ cursor: page.cursor, filters, limit: LIMIT });
  }
}
