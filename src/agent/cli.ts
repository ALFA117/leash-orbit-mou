/**
 * `pnpm agent "your prompt"`: Pepe pays the provider per token.
 * Options via env: PROVIDER_URL (default ws://localhost:8787), MAX_TOKENS (300), DEPOSIT_USDC (0.5),
 * MAX_PRICE_PER_TOKEN (1000 base units: a provider asking more is refused),
 * MAX_INPUT_PRICE_PER_TOKEN (0: a provider that charges for the prompt is refused).
 */
import { loadAgent } from "../lib/actors.ts";
import { describePrice, inputPriceFromEnv, priceFromEnv } from "../lib/price.ts";
import { Pepe } from "./pepe.ts";

const prompt = process.argv.slice(2).join(" ") || "Explain in three sentences why per-token payments need payment channels.";
const url = process.env.PROVIDER_URL ?? "ws://localhost:8787";
const maxTokens = Number(process.env.MAX_TOKENS ?? 300);
const deposit = BigInt(Math.round(Number(process.env.DEPOSIT_USDC ?? 0.5) * 1e7));

const pepe = new Pepe(loadAgent(), priceFromEnv("MAX_PRICE_PER_TOKEN"), inputPriceFromEnv("MAX_INPUT_PRICE_PER_TOKEN"));
console.error(`· Pepe pays at most ${describePrice(pepe.maxPricePerToken)}`);
const c = await pepe.ensureChannel(deposit, undefined, (s) => console.error(`· ${s}`));
let signTotal = 0;
const t0 = performance.now();
const r = await pepe.ask(url, c, prompt, maxTokens, {
  onText: (t) => process.stdout.write(t),
  onVoucher: (_a, _t, ms) => (signTotal += ms),
});
const secs = (performance.now() - t0) / 1000;
console.error(
  `\n· ${r.tokens} tokens, ${r.vouchers} vouchers signed off-chain (avg ${(signTotal / Math.max(1, r.vouchers)).toFixed(2)} ms), ` +
    `paid ${Number(r.paid) / 1e7} USDC in ${secs.toFixed(1)} s, 0 on-chain txs for this answer. model: ${r.model}`,
);
