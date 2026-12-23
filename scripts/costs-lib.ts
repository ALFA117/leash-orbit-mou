/**
 * Pure helpers for `pnpm costs` (scripts/costs.ts): no network, so they can be tested.
 */

/** One XLM is 10,000,000 stroops. */
export const STROOPS_PER_XLM = 10_000_000n;

/** Stroops as XLM with all 7 decimals, e.g. 2867579n -> "0.2867579". */
export function xlm(stroops: bigint): string {
  const neg = stroops < 0n;
  const v = neg ? -stroops : stroops;
  const s = `${v / STROOPS_PER_XLM}.${(v % STROOPS_PER_XLM).toString().padStart(7, "0")}`;
  return neg ? `-${s}` : s;
}

/** The steps the cost sheet prices. */
export type Step =
  | "open"
  | "top_up"
  | "provider_close"
  | "provider_settle"
  | "close_start"
  | "refund"
  | "merchant_payment"
  | "g_to_g_transfer";

export const STEP_LABEL: Record<Step, string> = {
  open: "channel open (smart account, through the guard)",
  top_up: "top_up (smart account, through the guard)",
  provider_close: "close by provider (voucher)",
  provider_settle: "settle by provider (voucher, channel stays open)",
  close_start: "close_start (smart account, through the guard)",
  refund: "refund after the wait (smart account, through the guard)",
  merchant_payment: "direct merchant payment (smart account, v6)",
  g_to_g_transfer: "G-to-G USDC transfer (x402 'exact' shape)",
};

/** Who pays the network fee of each step. */
export const STEP_PAYER: Record<Step, string> = {
  open: "agent's submitter",
  top_up: "agent's submitter",
  provider_close: "provider",
  provider_settle: "provider",
  close_start: "agent's submitter",
  refund: "agent's submitter",
  merchant_payment: "x402 facilitator",
  g_to_g_transfer: "x402 facilitator",
};

/** The contract call a transaction envelope makes, read from its JSON form (stellar-sdk 17 XDR objects). */
export interface Call {
  contract: string;
  fn: string;
  /** First argument when it is an address (the `from` of a token transfer). */
  firstAddress?: string;
  /** Second argument when it is an address (the `to` of a token transfer). */
  secondAddress?: string;
  /** Addresses whose signed authorization the transaction carries (a smart account, a payer). */
  signers: string[];
  feeBump: boolean;
  /** Resource fee the transaction declared (its ceiling), in stroops. */
  declaredResourceFee?: bigint;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (v && typeof v === "object" ? (v as Json) : undefined);

/** Reads the first operation of an envelope in its JSON form. Undefined unless it invokes a contract. */
export function describeCall(envelope: unknown): Call | undefined {
  const env = obj(envelope);
  const bump = obj(env?.tx_fee_bump);
  const inner = bump ? obj(obj(obj(obj(bump.tx)?.inner_tx)?.tx)?.tx) : obj(obj(env?.tx)?.tx);
  const op = obj((inner?.operations as unknown[] | undefined)?.[0]);
  const ihf = obj(obj(op?.body)?.invoke_host_function);
  const call = obj(obj(ihf?.host_function)?.invoke_contract);
  if (!call) return undefined;
  const first = obj((call.args as unknown[] | undefined)?.[0]);
  const second = obj((call.args as unknown[] | undefined)?.[1]);
  const fee = obj(obj(inner?.ext)?.v1)?.resource_fee;
  const signers: string[] = [];
  for (const a of (ihf?.auth as unknown[] | undefined) ?? []) {
    const c = obj(obj(a)?.credentials);
    const who = obj(c?.address_v2)?.address ?? obj(c?.address)?.address;
    if (typeof who === "string" && !signers.includes(who)) signers.push(who);
  }
  return {
    contract: String(call.contract_address),
    fn: String(call.function_name),
    firstAddress: typeof first?.address === "string" ? first.address : undefined,
    secondAddress: typeof second?.address === "string" ? second.address : undefined,
    signers,
    feeBump: !!bump,
    declaredResourceFee: fee === undefined ? undefined : BigInt(String(fee)),
  };
}

/** The step a recorded call is, or undefined for calls the sheet does not price (owner setters, deploys). */
export function classify(call: Call): Step | undefined {
  switch (call.fn) {
    case "open":
      return "open";
    case "top_up":
      return "top_up";
    case "close":
      return "provider_close";
    case "settle":
      return "provider_settle";
    case "close_start":
      return "close_start";
    case "refund":
      return "refund";
    case "transfer":
      // Only payments to a G account: a transfer to a contract creates a balance entry and costs more.
      if (!call.secondAddress?.startsWith("G")) return undefined;
      if (call.firstAddress?.startsWith("C")) return "merchant_payment";
      if (call.firstAddress?.startsWith("G")) return "g_to_g_transfer";
      return undefined;
    default:
      return undefined;
  }
}

/** How a Soroban transaction's resource fee was charged, from its result meta (JSON form). */
export interface FeeSplit {
  nonRefundable: bigint;
  /** Charged refundable part: rent, events and return value. */
  refundable: bigint;
  /** Rent, part of `refundable`. */
  rent: bigint;
}

/** Reads `soroban_meta.ext.v1` of a TransactionMeta v3 or v4 in its JSON form. */
export function feeSplit(meta: unknown): FeeSplit | undefined {
  const m = obj(meta);
  const body = obj(m?.v4) ?? obj(m?.v3);
  const v1 = obj(obj(obj(body?.soroban_meta)?.ext)?.v1);
  if (!v1) return undefined;
  const n = (k: string) => BigInt(String(v1[k] ?? 0));
  return {
    nonRefundable: n("total_non_refundable_resource_fee_charged"),
    refundable: n("total_refundable_resource_fee_charged"),
    rent: n("rent_fee_charged"),
  };
}

/** Ledger entries a transaction created, and existing entries whose time to live it extended, from its result meta. */
export function entryChanges(meta: unknown): { created: number; renewed: number } | undefined {
  const m = obj(meta);
  const body = obj(m?.v4) ?? obj(m?.v3);
  const ops = body?.operations as unknown[] | undefined;
  if (!ops) return undefined;
  let created = 0;
  let renewed = 0;
  for (const op of ops) {
    for (const c of (obj(op)?.changes as unknown[] | undefined) ?? []) {
      const ch = obj(c);
      const createdData = obj(obj(ch?.created)?.data);
      if (createdData && !("ttl" in createdData)) created++;
      if (obj(obj(ch?.updated)?.data)?.ttl) renewed++;
    }
  }
  return { created, renewed };
}

/**
 * Smallest number of paid requests for which one channel costs less in fees than
 * one on-chain payment per request: the channel's fees divided by one payment's fee,
 * rounded up. Vouchers inside a channel cost no fee.
 */
export function breakEven(channelFees: bigint, perPayment: bigint): number {
  if (perPayment <= 0n) throw new Error("the per-payment fee must be positive");
  return Number((channelFees + perPayment - 1n) / perPayment);
}

const TX_HASH = /^[0-9a-f]{64}$/;
const TX_KEYS = new Set(["hash", "transaction", "txHash"]);

/** Every transaction hash in a JSON document: 64-hex strings under keys named hash, transaction or txHash. */
export function hashesInJson(doc: unknown): string[] {
  const out = new Set<string>();
  const walk = (v: unknown, key?: string) => {
    if (typeof v === "string") {
      if (key && TX_KEYS.has(key) && TX_HASH.test(v)) out.add(v);
    } else if (Array.isArray(v)) {
      for (const x of v) walk(x, key);
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) walk(x, k);
    }
  };
  walk(doc);
  return [...out];
}

/** Every transaction hash linked as `…/tx/<hash>` in a Markdown document. */
export function hashesInMarkdown(text: string): string[] {
  return [...new Set([...text.matchAll(/\/tx\/([0-9a-f]{64})/g)].map((m) => m[1]!))];
}

/** Pads every column of a table to its widest cell. */
export function table(head: string[], rows: string[][]): string {
  const width = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (r: string[]) => r.map((c, i) => (c ?? "").padEnd(width[i]!)).join("  ").trimEnd();
  return [line(head), line(width.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}
