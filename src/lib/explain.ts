/** Names the contract that refused a call, and why. */
import { SorobanError } from "./soroban.ts";

/**
 * Every GuardError in contracts/channel-guard/src/guard.rs, by code. A test reads
 * guard.rs and fails if a code is missing here or named differently.
 */
export const GUARD_CODES: Readonly<Record<number, string>> = {
  4100: "NotInstalled",
  4101: "AlreadyInstalled",
  4102: "NotAllowed",
  4103: "NoSigner",
  4104: "ProviderNotApproved",
  4105: "BudgetExceeded",
  4106: "InvalidAmount",
  4107: "WrongChannelTerms",
  4108: "WaitTooLong",
  4109: "UnknownChannel",
  4110: "UnexpectedTransfer",
  4111: "InvalidParams",
  4112: "ProviderBudgetExceeded",
  4113: "ChannelExists",
  4114: "Frozen",
  4115: "CommitmentKeyNotApproved",
  4116: "MerchantNotApproved",
  4117: "PaymentTooLarge",
};

/** pepe-account's own error (contracts/pepe-account/src/contract.rs); no other contract here uses 42xx. */
export const ACCOUNT_CODES: Readonly<Record<number, string>> = {
  4200: "AgentIsOwner",
};

/** Why the network refused or dropped a transaction, for the result codes a fee account meets. */
const TX_CODES: Record<string, string> = {
  txBadSeq: "another transaction from the same fee account used its sequence number first; send it again",
  txTooLate: "it expired before a ledger took it",
  txInsufficientFee: "the fee was too low for the network's load",
  txInsufficientBalance: "the fee account has too little XLM",
  txNoAccount: "the fee account does not exist on this network",
  txBadAuth: "it was not signed by the fee account",
  txSorobanInvalid: "its Soroban resources did not match what the simulation asked for",
  txFailed: "it was included but failed while running",
  TRY_AGAIN_LATER: "the network was too busy to take it before its time bound",
};

export function explain(e: unknown, guard: string): { by: string; detail: string } {
  if (e instanceof SorobanError) {
    const code = e.contractCode;
    const top = firstLine(e.message);
    if (code && e.contractId === guard && GUARD_CODES[code]) return { by: `channel-guard #${code} ${GUARD_CODES[code]}`, detail: top };
    if (code && ACCOUNT_CODES[code]) return { by: `pepe-account #${code} ${ACCOUNT_CODES[code]}`, detail: top };
    if (code) return { by: `contract ${e.contractId?.slice(0, 6) ?? "?"}… error #${code}`, detail: top };
    if (e.resultCode) {
      const why = TX_CODES[e.resultCode.split(" ")[0] ?? ""];
      return { by: `Stellar network: ${e.resultCode}`, detail: why ? `${top}: ${why}` : top };
    }
    const notes = e.notes.join("; ");
    if (/re-entry/i.test(notes + e.message)) return { by: "Soroban host: contract re-entry refused", detail: `${top} (${notes})` };
    if (/Error\(Crypto, InvalidInput\)/.test(e.message)) return { by: "channel contract: ed25519 voucher check failed", detail: top };
    return { by: "Soroban host", detail: notes ? `${top} (${notes})` : top };
  }
  return { by: "client", detail: (e as Error).message };
}

function firstLine(s: string): string {
  const m = s.match(/HostError: [^\n]*/);
  return (m?.[0] ?? s.split("\n")[0] ?? s).slice(0, 220);
}
