/** Standalone provider: `pnpm provider` (WebSocket on HOST:PORT, default 127.0.0.1:8787). */
import { Keypair } from "@stellar/stellar-sdk";
import { listenOrExit, portFromEnv, runCli } from "../lib/cli.ts";
import { loadDeployment, loadSecrets, need } from "../lib/config.ts";
import { pickLlm } from "../lib/llm.ts";
import { describePrice, inputPriceFromEnv, maxInputTokensFromEnv, priceFromEnv } from "../lib/price.ts";
import { createProviderServer } from "./listen.ts";
import { Provider } from "./provider.ts";

await runCli("provider", async () => {
  const dep = loadDeployment();
  // PRICE_PER_TOKEN: USDC base units (1000) or USDC with a decimal point (0.0001). Default 1000.
  const pricePerToken = priceFromEnv("PRICE_PER_TOKEN");
  // MAX_INPUT_TOKENS: longer prompts are refused before the model runs. Default 4000, the most an open can carry.
  // INPUT_PRICE_PER_TOKEN: asked per prompt token, paid before the model runs. Default 0 (free).
  const maxInputTokens = maxInputTokensFromEnv("MAX_INPUT_TOKENS");
  const inputPricePerToken = inputPriceFromEnv("INPUT_PRICE_PER_TOKEN");
  const key = Keypair.fromSecret(need(loadSecrets("provider"), "PROVIDER_SECRET"));
  const provider = new Provider(dep, key, {
    onVoucher: (v, tokens) => console.log(`voucher +${tokens} tok  total ${Number(v.amount) / 1e7} USDC  ${v.channel.slice(0, 8)}…`),
    onReject: (ch, reason) => console.log(`rejected ${ch.slice(0, 8)}…: ${reason}`),
    onCashed: (ch, amount, tx) => console.log(`Pepe started a close on ${ch.slice(0, 8)}…: cashed ${Number(amount) / 1e7} USDC in ${tx.hash}`),
  }, await pickLlm(), undefined, { pricePerToken, maxInputTokens, inputPricePerToken });
  provider.watch();
  console.log(`price per token: ${describePrice(provider.pricePerToken)}`);
  console.log(
    `input: prompts up to ${provider.maxInputTokens} tokens, ${provider.inputPricePerToken > 0n ? `${describePrice(provider.inputPricePerToken)} per input token` : "not charged"}`,
  );

  const port = portFromEnv("PORT", 8787);
  // This machine only by default. Agents on other machines need HOST=0.0.0.0 (or this machine's
  // address); the routes that list or close channels answer this machine only either way.
  const host = process.env.HOST?.trim() || "127.0.0.1";
  listenOrExit("provider", createProviderServer(provider, { bindHost: host }), port, host, "PORT", (live) =>
    console.log(`provider ${provider.address} on ws://${host.includes(":") ? `[${host}]` : host}:${live}  model: ${provider.llm.name}`),
  );
});
