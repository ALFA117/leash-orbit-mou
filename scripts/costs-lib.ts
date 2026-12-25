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

/**
 * Fixed cost per channel against what it carries. The open and the close are paid once per
 * channel, whatever the token price, so their share of the value is fees / (tokens x price).
 * All amounts are integers: fees in stroops, the XLM price in millionths of a dollar, token
 * prices in USDC base units (1e-7 USDC), and 1 USDC = $1.
 */
export interface FeeShareInput {
  /** Fees paid once per channel (open + close), in stroops. */
  feeStroops: bigint;
  /** The XLM price in millionths of a dollar: $0.117294 is 117_294n. */
  xlmMicroUsd: bigint;
  /** The price per token in USDC base units. */
  priceBaseUnits: bigint;
}

/** The fixed cost in dollars, with `digits` decimals (rounded down): stroops x price / 1e13. */
export function feeUsd(i: Pick<FeeShareInput, "feeStroops" | "xlmMicroUsd">, digits = 6): string {
  const scaled = (i.feeStroops * i.xlmMicroUsd * 10n ** BigInt(digits)) / 10n ** 13n;
  const s = scaled.toString().padStart(digits + 1, "0");
  return `${s.slice(0, -digits)}.${s.slice(-digits)}`;
}

/**
 * The fewest tokens one channel must carry for the fixed cost to be under `sharePercent` %
 * of their value: the smallest n with fee x 100 < share x n x price. Exact, in integers.
 */
export function tokensForFeeShare(i: FeeShareInput, sharePercent: bigint): bigint {
  if (i.priceBaseUnits <= 0n || sharePercent <= 0n) throw new Error("price and share must be positive");
  // fee in $ = feeStroops x xlmMicroUsd / 1e13; value in $ = n x price / 1e7.
  // fee < share/100 x value  <=>  feeStroops x xlmMicroUsd x 100 < share x n x price x 1e6.
  const lhs = i.feeStroops * i.xlmMicroUsd * 100n;
  const per = sharePercent * i.priceBaseUnits * 1_000_000n;
  return lhs / per + 1n;
}

/** The fixed cost as a percent of `tokens` tokens' value, with 2 decimals (rounded half up). */
export function feeSharePercent(i: FeeShareInput, tokens: bigint): string {
  if (tokens <= 0n) throw new Error("tokens must be positive");
  // percent x 100 = fee x 100 x 100 / value, with fee and value in units of 1e-13 $.
  const num = i.feeStroops * i.xlmMicroUsd * 10_000n;
  const den = tokens * i.priceBaseUnits * 1_000_000n;
  const hundredths = (num * 2n + den) / (den * 2n);
  return `${hundredths / 100n}.${(hundredths % 100n).toString().padStart(2, "0")}%`;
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

/**
 * Ledgers an auth entry signed for a simulation stays valid. Simulations carry real signatures, and
 * the RPC that receives them could submit them, so they expire almost at once: 2 ledgers (about
 * 10 seconds) still covers the second simulation that follows the signing.
 */
export const AUTH_VALID_LEDGERS = 2;

/**
 * The label of a deployment file's smart account: "v6" for deployments/testnet.json (the current
 * deployment), "v5" for testnet.v5.json, "public v6" for public-pepe.json, "public v4" for
 * public-pepe.v4.json. Undefined for any other file name.
 */
export function accountLabel(fileName: string, current = "v6"): string | undefined {
  const m = fileName.match(/^(testnet|public-pepe)(?:\.(v\d+))?\.json$/);
  if (!m) return undefined;
  const v = m[2] ?? current;
  return m[1] === "public-pepe" ? `public ${v}` : v;
}

/**
 * Whether a recorded transaction belongs in the sheet. Before v6 a transfer out of the smart account
 * was not a merchant payment (it was an attack or an owner's proof), so only the current version's
 * transfers count as merchant payments.
 */
export function isPriced(step: Step | undefined, account: string, current = "v6"): step is Step {
  if (!step) return false;
  if (step === "merchant_payment") return account === current || account === `public ${current}`;
  return true;
}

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

/** The voucher a simulated close cashes: `step` more than already withdrawn, never more than deposited. */
export function voucherAmount(withdrawn: bigint, deposited: bigint, step: bigint): bigint {
  return withdrawn + step > deposited ? deposited : withdrawn + step;
}

/** The parts of a channel's state the simulations need to pick one. */
export interface ChannelPick {
  channel: string;
  from: string;
  to: string;
  commitmentKey: string;
  balance: bigint;
  closeEffectiveAt?: number;
}

/**
 * Picks, from channels listed oldest first, the newest one that is open and funded (for top_up,
 * close and close_start) and the newest one whose close_start wait is over and that still holds
 * money (for refund). Both must belong to `from`, use the pinned voucher key and pay an approved provider.
 */
export function pickChannels<T extends ChannelPick>(
  states: T[],
  o: { from: string; commitmentKey: string; providers: string[]; ledger: number },
): { open?: T; refundable?: T } {
  const ours = states.filter((s) => s.from === o.from && s.commitmentKey === o.commitmentKey && o.providers.includes(s.to) && s.balance > 0n);
  return {
    open: ours.findLast((s) => s.closeEffectiveAt === undefined),
    refundable: ours.findLast((s) => s.closeEffectiveAt !== undefined && o.ledger >= s.closeEffectiveAt),
  };
}

/** The fields of a recorded transaction the break-even needs. */
export interface RecordedFee {
  hash: string;
  step: Step;
  account: string;
  createdAt: string;
  successful: boolean;
  feeCharged: bigint;
  /** The contract the transaction called: for a close, the channel. */
  contract: string;
  rent?: bigint;
}

/** Middle value, the lower one for an even count. */
function median(v: bigint[]): bigint | undefined {
  const s = [...v].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  return s.length ? s[Math.floor((s.length - 1) / 2)] : undefined;
}

/**
 * Break-even of every recorded open (rows in ledger order) against the latest recorded G-to-G payment.
 * The close added to each open is, in order of preference: the latest recorded close by provider on a
 * channel of the current guard (`currentChannels`), the simulated close of the current version, or
 * the median of all recorded closes. The chosen close is returned with a label that says which.
 */
export function recordedBreakEven(rows: RecordedFee[], o: { currentChannels: Set<string>; simulatedClose?: bigint }) {
  const ok = rows.filter((r) => r.successful);
  const payment = ok.filter((r) => r.step === "g_to_g_transfer").at(-1);
  const closes = ok.filter((r) => r.step === "provider_close");
  const current = closes.filter((r) => o.currentChannels.has(r.contract)).at(-1);
  const close: { fee: bigint; basis: string; hash?: string } | undefined = current
    ? { fee: current.feeCharged, basis: "recorded close on the current guard", hash: current.hash }
    : o.simulatedClose !== undefined
      ? { fee: o.simulatedClose, basis: "simulated close of the current version" }
      : median(closes.map((r) => r.feeCharged)) !== undefined
        ? { fee: median(closes.map((r) => r.feeCharged))!, basis: `median of ${closes.length} recorded closes` }
        : undefined;
  const opens = ok
    .filter((r) => r.step === "open")
    .map((r) => ({
      open: r.hash,
      date: r.createdAt,
      account: r.account,
      openFee: r.feeCharged,
      rent: r.rent,
      closeFee: close?.fee,
      perPayment: payment?.feeCharged,
      n: close && payment ? breakEven(r.feeCharged + close.fee, payment.feeCharged) : undefined,
    }));
  return { payment, close, opens };
}
