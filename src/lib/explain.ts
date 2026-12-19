/** Names the contract that refused a call, and why. */
import { SorobanError } from "./soroban.ts";

/** From contracts/channel-guard/src/guard.rs. */
const GUARD_CODES: Record<number, string> = {
  4102: "NotAllowed",
  4104: "ProviderNotApproved",
  4105: "BudgetExceeded",
  4107: "WrongChannelTerms",
  4108: "WaitTooLong",
  4109: "UnknownChannel",
  4110: "UnexpectedTransfer",
  4111: "InvalidParams",
  4112: "ProviderBudgetExceeded",
  4113: "ChannelExists",
  4114: "Frozen",
  4115: "CommitmentKeyNotApproved",
};

export function explain(e: unknown, guard: string): { by: string; detail: string } {
  if (e instanceof SorobanError) {
    const code = e.contractCode;
    const top = firstLine(e.message);
    if (code && e.contractId === guard && GUARD_CODES[code]) return { by: `channel-guard #${code} ${GUARD_CODES[code]}`, detail: top };
    if (code) return { by: `contract ${e.contractId?.slice(0, 6) ?? "?"}… error #${code}`, detail: top };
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
