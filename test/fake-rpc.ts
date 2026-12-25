/** A scripted Soroban RPC for tests: no network. Not a test file itself (the runner takes test/*.test.ts). */
import { SorobanDataBuilder, type Transaction, type rpc, xdr } from "@stellar/stellar-sdk";

export type Send = rpc.Api.SendTransactionResponse["status"] | Error | { status: "ERROR"; errorResult: xdr.TransactionResult };
export type Get = "NOT_FOUND" | "SUCCESS" | Error | { status: "FAILED"; resultXdr: xdr.TransactionResult };

/**
 * Answers sendTransaction and getTransaction from a script (the last answer repeats),
 * simulates every call as a success that needs no signature, and gives the fee account
 * the next sequence number once a transaction is in a ledger. `closeTime` is when the RPC's latest
 * ledger closed (in seconds); without it, the RPC looks far behind.
 */
export function fakeRpc(script: { send?: Send[]; get?: Get[]; ledger?: number; closeTime?: () => number } = {}) {
  const log: string[] = [];
  const sent: Transaction[] = [];
  let seq = 100n;
  let ledger = 0;
  const next = <T>(list: T[] | undefined, fallback: T): T => (list && list.length > 1 ? (list.shift() as T) : (list?.[0] ?? fallback));
  const server = {
    async getLedgerEntries() {
      log.push(`account ${seq}`);
      return { entries: [{ val: { type: "account", value: { seqNum: seq } } }], latestLedger: ledger };
    },
    async simulateTransaction() {
      return { _parsed: true, id: "1", latestLedger: ledger, events: [], minResourceFee: "100", transactionData: new SorobanDataBuilder(), result: { auth: [], retval: xdr.ScVal.scvVoid() } };
    },
    async getLatestLedger() {
      return { id: "x", sequence: script.ledger ?? 1_000, protocolVersion: 23 };
    },
    async sendTransaction(tx: Transaction) {
      sent.push(tx);
      const hash = Buffer.from(tx.hash()).toString("hex");
      const a = next(script.send, "PENDING" as Send);
      log.push(`send ${tx.sequence} ${a instanceof Error ? "threw" : typeof a === "string" ? a : a.status}`);
      if (a instanceof Error) throw a;
      return typeof a === "string" ? { status: a, hash, latestLedger: ledger, latestLedgerCloseTime: 0 } : { ...a, hash, latestLedger: ledger, latestLedgerCloseTime: 0 };
    },
    async getTransaction(hash: string) {
      const a = next(script.get, "SUCCESS" as Get);
      log.push(`get ${a instanceof Error ? "threw" : typeof a === "string" ? a : a.status}`);
      if (a instanceof Error) throw a;
      if (a === "SUCCESS") {
        seq += 1n; // the transaction used its sequence number
        return { status: "SUCCESS", txHash: hash, ledger: ++ledger, returnValue: xdr.ScVal.scvU32(42) };
      }
      if (a === "NOT_FOUND") return { status: "NOT_FOUND", txHash: hash, latestLedgerCloseTime: script.closeTime?.() ?? 0 };
      return { ...a, txHash: hash, ledger: ++ledger };
    },
  };
  return { server: server as unknown as rpc.Server, log, sent };
}
