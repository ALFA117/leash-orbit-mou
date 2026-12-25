/**
 * Pay-per-token streaming protocol over a WebSocket.
 *
 *   agent  -> provider  {type:"open", channel, prompt, maxTokens, resume?}   (prompt: text, or a list of chat messages)
 *   provider -> agent   {type:"ready", pricePerToken, creditTokens, model, paid, inputTokens?, inputPricePerToken?}
 *   provider -> agent   {type:"tokens", text, tokens, owed}      (repeated)
 *   agent  -> provider  {type:"voucher", amount, sig}            (one per "tokens")
 *   provider -> agent   {type:"done", outputTokens, owed, finish?}
 *   either             {type:"error", reason}
 *
 * `inputTokens` and `inputPricePerToken` come together, only from a provider that charges for
 * the prompt. Their product is then asked right after "ready", by a "tokens" message with no
 * text and `tokens: 0`, and the model starts only once a voucher pays it.
 *
 * `resume` is the agent's best voucher so far. It settles anything an earlier
 * connection left unpaid, even if the provider lost its own copy.
 *
 * The provider never lets unpaid tokens on a channel exceed `creditTokens`: if vouchers
 * stop, generation pauses and then aborts. The agent never signs more than the
 * tokens it actually received nor more
 * than its own per-request cap, so neither side can lose more than a few
 * tokens' worth of value.
 */
export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}
/** One question, or a whole conversation. */
export type Prompt = string | ChatMessage[];
/** "length": the answer was cut at the token maximum. */
export type Finish = "stop" | "length";

/** The list price: 0.0001 USDC per output token (USDC has 7 decimals). */
export const LIST_PRICE = 1_000n;

export type AgentMsg =
  | { type: "open"; channel: string; prompt: Prompt; maxTokens: number; resume?: { amount: string; sig: string } }
  | { type: "voucher"; amount: string; sig: string };

export type ProviderMsg =
  | { type: "ready"; pricePerToken: string; creditTokens: number; model: string; paid: string; inputTokens?: number; inputPricePerToken?: string }
  | { type: "tokens"; text: string; tokens: number; owed: string }
  | { type: "done"; outputTokens: number; owed: string; finish?: Finish }
  | { type: "error"; reason: string };

export function send(ws: { send(data: string): void }, msg: AgentMsg | ProviderMsg): void {
  ws.send(JSON.stringify(msg));
}

/** For the whole conversation. */
export const MAX_PROMPT_CHARS = 20_000;
const ROLES = new Set(["system", "user", "assistant"]);

function parsePrompt(p: unknown): Prompt | undefined {
  if (typeof p === "string") return p.length <= MAX_PROMPT_CHARS ? p : undefined;
  if (!Array.isArray(p) || p.length === 0 || p.length > 500) return undefined;
  const out: ChatMessage[] = [];
  let chars = 0;
  for (const m of p as ({ role?: unknown; content?: unknown } | null)[]) {
    if (!m || typeof m.role !== "string" || !ROLES.has(m.role) || typeof m.content !== "string") return undefined;
    chars += m.content.length;
    out.push({ role: m.role as ChatMessage["role"], content: m.content });
  }
  return chars <= MAX_PROMPT_CHARS ? out : undefined;
}

/** An amount in token base units: a whole number written in digits, small enough for an i128. */
const isAmount = (v: unknown): v is string => typeof v === "string" && /^\d{1,39}$/.test(v);
/** A count of tokens. */
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

const isVoucher = (v: unknown): v is { amount: string; sig: string } => {
  const x = v as { amount?: unknown; sig?: unknown } | null;
  return isAmount(x?.amount) && typeof x?.sig === "string" && /^[0-9a-f]{128}$/i.test(x.sig);
};

function parseObject(raw: string): Partial<Record<string, unknown>> | undefined {
  try {
    const m = JSON.parse(raw) as unknown;
    return m && typeof m === "object" && !Array.isArray(m) ? (m as Partial<Record<string, unknown>>) : undefined;
  } catch {
    return undefined;
  }
}

/** Long enough for any model name or reason; anything longer is cut. */
const MAX_LABEL = 500;

/**
 * The agent's side of `parseAgentMsg`: checks every field of what the provider
 * sent, since the provider is not trusted either. Returns undefined for anything
 * that is not exactly one of the provider's messages. Unknown fields are dropped.
 */
export function parseProviderMsg(raw: string): ProviderMsg | undefined {
  const m = parseObject(raw);
  switch (m?.type) {
    case "ready": {
      if (!isAmount(m.pricePerToken) || !isCount(m.creditTokens) || typeof m.model !== "string" || !isAmount(m.paid)) return undefined;
      const ready: ProviderMsg = { type: "ready", pricePerToken: m.pricePerToken, creditTokens: m.creditTokens, model: m.model.slice(0, MAX_LABEL), paid: m.paid };
      if (m.inputTokens === undefined && m.inputPricePerToken === undefined) return ready;
      // Both or neither: a price without a count (or the reverse) cannot be checked.
      if (!isCount(m.inputTokens) || !isAmount(m.inputPricePerToken)) return undefined;
      return { ...ready, inputTokens: m.inputTokens, inputPricePerToken: m.inputPricePerToken };
    }
    case "tokens":
      if (typeof m.text !== "string" || !isCount(m.tokens) || !isAmount(m.owed)) return undefined;
      return { type: "tokens", text: m.text, tokens: m.tokens, owed: m.owed };
    case "done": {
      if (!isCount(m.outputTokens) || !isAmount(m.owed)) return undefined;
      if (m.finish !== undefined && m.finish !== "stop" && m.finish !== "length") return undefined;
      const done: ProviderMsg = { type: "done", outputTokens: m.outputTokens, owed: m.owed };
      return m.finish === undefined ? done : { ...done, finish: m.finish };
    }
    case "error":
      return typeof m.reason === "string" ? { type: "error", reason: m.reason.slice(0, MAX_LABEL) } : undefined;
    default:
      return undefined;
  }
}

/** Checks every field: the other side is not trusted. Returns undefined for anything else. */
export function parseAgentMsg(raw: string): AgentMsg | undefined {
  let m: Partial<Record<string, unknown>> | null;
  try {
    m = JSON.parse(raw) as typeof m;
  } catch {
    return undefined;
  }
  if (m?.type === "voucher" && isVoucher(m)) return { type: "voucher", amount: m.amount, sig: m.sig };
  const prompt = m?.type === "open" ? parsePrompt(m.prompt) : undefined;
  if (
    m?.type === "open" &&
    prompt !== undefined &&
    typeof m.channel === "string" &&
    Number.isSafeInteger(m.maxTokens) &&
    (m.maxTokens as number) > 0 &&
    (m.resume === undefined || isVoucher(m.resume))
  ) {
    return { type: "open", channel: m.channel, prompt, maxTokens: m.maxTokens as number, resume: m.resume as { amount: string; sig: string } | undefined };
  }
  return undefined;
}
