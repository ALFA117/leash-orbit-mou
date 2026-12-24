/** channel-guard error codes and how to find them in a Soroban simulation. */
import { humanizeEvents, type xdr } from "@stellar/stellar-sdk";
import { GUARD_CODES } from "../../../src/lib/guard-codes.ts";

/** From src/lib/guard-codes.ts, the one list of channel-guard codes (v5: 4100-4115, v6 adds 4116 and 4117). */
export { GUARD_CODES };

export interface ContractError {
  contract: string;
  code: number;
}

/**
 * Contract errors raised anywhere in the call tree, innermost first, from the
 * diagnostic events. An error inside `__check_auth` reaches the top level only
 * as Error(Auth, InvalidAction), so the guard's own code is read from here.
 */
export function contractErrors(events: xdr.DiagnosticEvent[] | undefined): ContractError[] {
  const out: ContractError[] = [];
  for (const e of humanizeEvents(events ?? [])) {
    const [tag, err] = e.topics as [unknown, { type?: string; code?: number } | undefined];
    if (tag === "error" && err?.type === "contract" && typeof err.code === "number" && e.contractId) {
      if (!out.some((o) => o.contract === e.contractId && o.code === err.code)) out.push({ contract: e.contractId, code: err.code });
    }
  }
  return out;
}

/** Contract errors written as text in a simulation error string, e.g. "Error(Contract, #4110)". */
export function codesInText(text: string): number[] {
  return [...text.matchAll(/Error\(Contract, #(\d+)\)/g)].map((m) => Number(m[1]));
}

export interface GuardVerdict {
  /** The guard refused, with this code. */
  byGuard: boolean;
  code?: number;
  name?: string;
  contract?: string;
}

/** Was the refusal raised by channel-guard at `guard`? Looks at the innermost error. */
export function guardVerdict(errors: ContractError[], guard: string): GuardVerdict {
  const first = errors[0];
  if (!first) return { byGuard: false };
  const byGuard = first.contract === guard && GUARD_CODES[first.code] !== undefined;
  return { byGuard, code: first.code, contract: first.contract, ...(byGuard ? { name: GUARD_CODES[first.code] } : {}) };
}

export function describeCode(code: number | undefined): string {
  return code === undefined ? "no contract error" : `#${code}${GUARD_CODES[code] ? ` ${GUARD_CODES[code]}` : ""}`;
}
