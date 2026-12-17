/**
 * `pnpm gateway`: the OpenAI-style API on http://127.0.0.1:8788/v1, paid by Pepe.
 * Needs a running provider (`pnpm demo` or `pnpm provider`). Reads only Pepe's key file.
 *
 *   GATEWAY_PORT (8788), PROVIDER_URL (ws://localhost:8787),
 *   DEPOSIT_USDC (0.5: how much each channel opening or top-up locks),
 *   LEASH_GATEWAY_KEY (if set, apps must send it as their API key)
 */
import { Pepe } from "../agent/pepe.ts";
import { loadAgent } from "../lib/actors.ts";
import { explain } from "../lib/explain.ts";
import { LIST_PRICE } from "../lib/protocol.ts";
import { createGateway } from "./gateway.ts";

const port = Number(process.env.GATEWAY_PORT ?? 8788);
const url = process.env.PROVIDER_URL ?? "ws://localhost:8787";
const deposit = BigInt(Math.round(Number(process.env.DEPOSIT_USDC ?? 0.5) * 1e7));
const a = loadAgent();
const pepe = new Pepe(a);

createGateway({
  apiKey: process.env.LEASH_GATEWAY_KEY || undefined,
  async pay(messages, maxTokens, onText, signal) {
    const c = await pepe.ensureChannel(deposit, undefined, (s) => console.log(`· ${s}`), BigInt(maxTokens) * LIST_PRICE);
    return pepe.ask(url, c, messages, maxTokens, { onText, signal });
  },
  describe(e) {
    const { by } = explain(e, a.dep.channelGuard);
    if (by.startsWith("channel-guard")) return { status: 402, message: `Pepe's leash refused to pay: ${by}` };
    if ((e as { code?: string }).code === "ECONNREFUSED") return { status: 502, message: `no provider at ${url}: run \`pnpm demo\` first` };
    return { status: 502, message: (e as Error).message.split("\n")[0]! };
  },
  onPaid: (r) => console.log(`paid ${Number(r.paid) / 1e7} USDC for ${r.tokens} tokens, ${r.vouchers} vouchers (${r.model})`),
}).listen(port, "127.0.0.1", () => console.log(`OpenAI-style API on http://127.0.0.1:${port}/v1, paid per token by ${a.dep.pepeAccount.slice(0, 6)}…`));
