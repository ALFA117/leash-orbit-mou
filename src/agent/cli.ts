/**
 * `pnpm agent "your prompt"`: Pepe pays the provider per token.
 * Options via env: PROVIDER_URL (default ws://localhost:${PORT:-8787}), MAX_TOKENS (300), DEPOSIT_USDC (0.5),
 * PROVIDER_ADDRESS (who is paid, G...; default: the provider in the deployment file; the owner must have approved it),
 * MAX_PRICE_PER_TOKEN (1000 base units: a provider asking more is refused),
 * MAX_INPUT_PRICE_PER_TOKEN (0: a provider that charges for the prompt is refused).
 * A PROVIDER_ADDRESS, MAX_TOKENS or DEPOSIT_USDC that is not valid stops it before anything else.
 * It checks that the provider answers before it opens or tops up a channel: with no provider it
 * exits 1 and sends nothing, as when the provider announces another address or too high a price. Errors print one named line; VERBOSE=1 adds the stack.
 */
import { loadAgent } from "../lib/actors.ts";
import { providerAddress, providerUrl, runCli } from "../lib/cli.ts";
import { loadDeployment } from "../lib/config.ts";
import { depositFromEnv, inputPriceFromEnv, maxTokensFromEnv, priceFromEnv } from "../lib/price.ts";
import { runAgent } from "./agent-run.ts";
import { Pepe } from "./pepe.ts";

await runCli(
  "agent",
  async () => {
    await runAgent({
      url: providerUrl(),
      provider: providerAddress(),
      prompt: process.argv.slice(2).join(" ") || "Explain in three sentences why per-token payments need payment channels.",
      maxTokens: maxTokensFromEnv(),
      deposit: depositFromEnv(),
      pepe: () => new Pepe(loadAgent(), priceFromEnv("MAX_PRICE_PER_TOKEN"), inputPriceFromEnv("MAX_INPUT_PRICE_PER_TOKEN")),
    });
  },
  { guard: () => loadDeployment().channelGuard },
);
