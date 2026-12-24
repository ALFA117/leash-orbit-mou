/**
 * Every GuardError in contracts/channel-guard/src/guard.rs, by code. The one list in the repo:
 * src/lib/explain.ts, interop/x402 and interop/sak import it. It imports nothing, so the interop
 * packages can use it without the root's dependencies. test/guards.test.ts reads guard.rs and
 * fails if a code is missing here or named differently.
 *
 * v5 has 4100-4115. v6 adds 4116 and 4117 for direct payments to approved merchants.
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
