/**
 * What channel-guard must answer to the calls the demo simulates, per guard
 * version. Pure, so the tests can pin it.
 *
 * Codes and names follow contracts/channel-guard/src/guard.rs (v5: 4100-4115;
 * v6 adds 4116 MerchantNotApproved and 4117 PaymentTooLarge).
 */
import type { GuardTarget } from "./target.ts";

export const GUARD_ERRORS: Readonly<Record<number, string>> = {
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

/**
 * Expected guard code for `token.transfer(wallet -> to, amount)` signed by the
 * agent with no channel approval pending, or `null` when the guard should
 * allow it.
 *
 * - v5 has no direct payments: any such transfer is #4110 UnexpectedTransfer.
 * - v6 treats it as a direct payment: #4116 when `to` is not an approved
 *   merchant, #4106 for a non-positive amount, #4117 when it is above
 *   `max_payment` (or `max_payment` is 0), otherwise allowed (budget permitting).
 */
export function expectedDirectTransferCode(target: GuardTarget, to: string, amount: bigint): number | null {
  if (target.paramsVersion === 5) return 4110;
  if (!target.merchants.includes(to)) return 4116;
  if (amount <= 0n) return 4106;
  if (target.maxPayment === 0n || amount > target.maxPayment) return 4117;
  return null;
}

/** A v6-only extra check: a payment one unit above `max_payment` to the first merchant (#4117). */
export function merchantOverLimitCheck(target: GuardTarget): { to: string; amount: bigint; code: number } | undefined {
  const to = target.merchants[0];
  if (target.paramsVersion !== 6 || to === undefined) return undefined;
  const amount = target.maxPayment + 1n;
  const code = expectedDirectTransferCode(target, to, amount);
  return code === null ? undefined : { to, amount, code };
}

export interface Verdict {
  call: string;
  refused: boolean;
  /** The guard code the call must fail with, or null when it must succeed. */
  expectedCode: number | null;
  codes: { contract: string; code: number }[];
  guardCode?: number;
  guardError?: string;
  ok: boolean;
}

/** Builds the verdict for one simulation from the contract errors it raised. */
export function verdict(call: string, guard: string, refused: boolean, codes: { contract: string; code: number }[], expectedCode: number | null): Verdict {
  const g = codes.find((c) => c.contract === guard);
  return {
    call,
    refused,
    expectedCode,
    codes,
    guardCode: g?.code,
    guardError: g ? GUARD_ERRORS[g.code] : undefined,
    ok: expectedCode === null ? !refused : refused && g?.code === expectedCode,
  };
}
