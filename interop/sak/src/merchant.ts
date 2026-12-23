/**
 * The v6 "fresh merchant" plan of the demo: who goes into the rule's merchants,
 * how much the agent pays, and what the wallet must hold at the end. Pure, so
 * the tests can pin it.
 */
import { expectedDirectTransferCode } from "./expect.ts";
import type { GuardTarget } from "./target.ts";

/** The demo's direct payment: 0.01 USDC, or `max_payment` if that is smaller. */
export const DIRECT_AMOUNT = 100_000n;

/** Whether this target asks the demo to create and pay its own merchant. */
export function wantsFreshMerchant(target: GuardTarget): boolean {
  return target.paramsVersion === 6 && target.freshMerchant;
}

/**
 * The target the demo installs: with a fresh merchant, that merchant goes first
 * in `merchants` (so the #4117 check targets it), followed by the file's own
 * merchants. Without one, the target is unchanged.
 */
export function withFreshMerchant(target: GuardTarget, merchant: string | undefined): GuardTarget {
  if (merchant === undefined) return target;
  if (!wantsFreshMerchant(target)) throw new Error("a fresh merchant needs a v6 target with freshMerchant: true");
  return { ...target, merchants: [merchant, ...target.merchants.filter((m) => m !== merchant)] };
}

/** min(max_payment, DIRECT_AMOUNT). */
export function merchantPaymentAmount(maxPayment: bigint): bigint {
  return maxPayment < DIRECT_AMOUNT ? maxPayment : DIRECT_AMOUNT;
}

/**
 * The payment the demo sends to `merchant`, after checking that the guard
 * should allow it. Throws (so nothing is sent) when it would be refused, for
 * example when `max_payment` is 0 and the amount comes out as 0.
 */
export function plannedMerchantPayment(target: GuardTarget, merchant: string): bigint {
  const amount = merchantPaymentAmount(target.maxPayment);
  const code = expectedDirectTransferCode(target, merchant, amount);
  if (code !== null) {
    throw new Error(`a payment of ${amount} to the merchant would be refused by this target (#${code}); nothing to send`);
  }
  return amount;
}

/** The channel is refunded in full, so the wallet ends with what it was funded minus the merchant payment. */
export function expectedFinalBalance(funded: bigint, merchantPaid: bigint): bigint {
  return funded - merchantPaid;
}
