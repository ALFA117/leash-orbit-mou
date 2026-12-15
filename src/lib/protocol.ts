/**
 * Pay-per-token streaming protocol over a WebSocket.
 *
 *   agent  -> provider  {type:"open", channel, prompt, maxTokens, resume?}
 *   provider -> agent   {type:"ready", pricePerToken, creditTokens, model, paid}
 *   provider -> agent   {type:"tokens", text, tokens, owed}      (repeated)
 *   agent  -> provider  {type:"voucher", amount, sig}            (one per "tokens")
 *   provider -> agent   {type:"done", outputTokens, owed}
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
export type AgentMsg =
  | { type: "open"; channel: string; prompt: string; maxTokens: number; resume?: { amount: string; sig: string } }
  | { type: "voucher"; amount: string; sig: string };

export type ProviderMsg =
  | { type: "ready"; pricePerToken: string; creditTokens: number; model: string; paid: string }
  | { type: "tokens"; text: string; tokens: number; owed: string }
  | { type: "done"; outputTokens: number; owed: string }
  | { type: "error"; reason: string };

export function send(ws: { send(data: string): void }, msg: AgentMsg | ProviderMsg): void {
  ws.send(JSON.stringify(msg));
}

export const MAX_PROMPT_CHARS = 20_000;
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
  if (
    m?.type === "open" &&
    typeof m.channel === "string" &&
    typeof m.prompt === "string" &&
    m.prompt.length <= MAX_PROMPT_CHARS &&
    Number.isSafeInteger(m.maxTokens) &&
    (m.maxTokens as number) > 0 &&
    (m.resume === undefined || isVoucher(m.resume))
  ) {
    return { type: "open", channel: m.channel, prompt: m.prompt, maxTokens: m.maxTokens as number, resume: m.resume as { amount: string; sig: string } | undefined };
  }
  return undefined;
}
