/**
 * Pay-per-token streaming protocol over a WebSocket.
 *
 *   agent  -> provider  {type:"open", channel, prompt, maxTokens}
 *   provider -> agent   {type:"ready", pricePerToken, creditTokens, model}
 *   provider -> agent   {type:"tokens", text, tokens, owed}      (repeated)
 *   agent  -> provider  {type:"voucher", amount, sig}            (one per "tokens")
 *   provider -> agent   {type:"done", outputTokens, owed}
 *   agent  -> provider  {type:"voucher", ...}                    (final settle-up)
 *   either             {type:"error", reason}
 *
 * The provider never lets unpaid tokens exceed `creditTokens`: if vouchers
 * stop, generation pauses and then aborts. The agent never signs more than the
 * tokens it actually received (with a small tolerance for estimation) nor more
 * than its own per-request cap, so neither side can lose more than a few
 * tokens' worth of value.
 */
export type AgentMsg =
  | { type: "open"; channel: string; prompt: string; maxTokens: number }
  | { type: "voucher"; amount: string; sig: string };

export type ProviderMsg =
  | { type: "ready"; pricePerToken: string; creditTokens: number; model: string; paid: string }
  | { type: "tokens"; text: string; tokens: number; owed: string }
  | { type: "done"; outputTokens: number; owed: string }
  | { type: "error"; reason: string };

export function send(ws: { send(data: string): void }, msg: AgentMsg | ProviderMsg): void {
  ws.send(JSON.stringify(msg));
}
