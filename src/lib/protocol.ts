/**
 * Pay-per-token streaming protocol over a WebSocket.
 *
 *   agent  -> provider  {type:"open", channel, prompt, maxTokens, resume?}   (prompt: text, or a list of chat messages)
 *   provider -> agent   {type:"ready", pricePerToken, creditTokens, model, paid}
 *   provider -> agent   {type:"tokens", text, tokens, owed}      (repeated)
 *   agent  -> provider  {type:"voucher", amount, sig}            (one per "tokens")
 *   provider -> agent   {type:"done", outputTokens, owed, finish?}
 *   either             {type:"error", reason}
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
  | { type: "ready"; pricePerToken: string; creditTokens: number; model: string; paid: string }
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

const isVoucher = (v: unknown): v is { amount: string; sig: string } => {
  const x = v as { amount?: unknown; sig?: unknown } | null;
  return typeof x?.amount === "string" && /^\d{1,39}$/.test(x.amount) && typeof x.sig === "string" && /^[0-9a-f]{128}$/i.test(x.sig);
};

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
