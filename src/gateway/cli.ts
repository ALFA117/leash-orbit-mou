/**
 * `pnpm gateway`: the OpenAI-style API on http://127.0.0.1:8788/v1, paid by Pepe.
 * Needs a running provider (`pnpm demo` or `pnpm provider`). Reads only Pepe's key file.
 *
 *   GATEWAY_PORT (8788), PROVIDER_URL (ws://localhost:${PORT:-8787}),
 *   DEPOSIT_USDC (0.5: how much each channel opening or top-up locks),
 *   LEASH_IDLE_MS (30000: a provider silent this long is dropped, so the next request is served),
 *   LEASH_GATEWAY_KEY (if set, apps must send it as their API key),
 *   MAX_PRICE_PER_TOKEN (1000 base units: a provider asking more is refused),
 *   MAX_INPUT_PRICE_PER_TOKEN (0: a provider that charges for the prompt is refused)
 */
import { Pepe } from "../agent/pepe.ts";
import { loadAgent } from "../lib/actors.ts";
import { providerUrl } from "../lib/cli.ts";
import { explain } from "../lib/explain.ts";
import { describePrice, inputPriceFromEnv, priceFromEnv } from "../lib/price.ts";
import { createGateway, payWithPepe } from "./gateway.ts";

const port = Number(process.env.GATEWAY_PORT ?? 8788);
const url = providerUrl();
const deposit = BigInt(Math.round(Number(process.env.DEPOSIT_USDC ?? 0.5) * 1e7));
const a = loadAgent();
const pepe = new Pepe(a, priceFromEnv("MAX_PRICE_PER_TOKEN"), inputPriceFromEnv("MAX_INPUT_PRICE_PER_TOKEN"));
console.log(`· Pepe pays at most ${describePrice(pepe.maxPricePerToken)}`);
// Settles opens whose answer was lost before a restart (network errors leave them for later).
await pepe.reconcile(undefined, (s) => console.log(`· ${s}`)).catch((e: unknown) => console.log(`· could not check pending channels: ${(e as Error).message}`));

createGateway({
  apiKey: process.env.LEASH_GATEWAY_KEY || undefined,
  pay: payWithPepe(pepe, url, deposit, (s) => console.log(`· ${s}`)),
  describe(e) {
    const { by } = explain(e, a.dep.channelGuard);
    if (by.startsWith("channel-guard")) return { status: 402, message: `Pepe's leash refused to pay: ${by}` };
    if ((e as { code?: string }).code === "ECONNREFUSED") return { status: 502, message: `no provider at ${url}: run \`pnpm demo\` first` };
    return { status: 502, message: (e as Error).message.split("\n")[0]! };
  },
  onPaid: (r) => console.log(`paid ${Number(r.paid) / 1e7} USDC for ${r.tokens} tokens, ${r.vouchers} vouchers (${r.model})`),
}).listen(port, "127.0.0.1", () => console.log(`OpenAI-style API on http://127.0.0.1:${port}/v1, paid per token by ${a.dep.pepeAccount.slice(0, 6)}…`));
