/**
 * An ordinary app built with the official OpenAI SDK. The only change is `baseURL`:
 * the answer is paid per token on Stellar testnet, from Pepe's leashed account.
 *
 *   pnpm demo       (terminal 1: the provider)
 *   pnpm gateway    (terminal 2: Pepe pays)
 *   pnpm example    (terminal 3: this app)
 *
 * When the leash refuses a payment, the gateway answers HTTP 402 with the reason.
 */
import OpenAI from "openai";

const baseURL = process.env.OPENAI_BASE_URL ?? "http://127.0.0.1:8788/v1";
const ai = new OpenAI({ baseURL, apiKey: process.env.LEASH_GATEWAY_KEY ?? "not-needed" });

try {
  const stream = await ai.chat.completions.create({
    model: "leash",
    max_tokens: 200,
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      { role: "system", content: "Answer in one or two short sentences." },
      { role: "user", content: "My favourite planet is Saturn." },
      { role: "assistant", content: "Good choice, its rings are beautiful." },
      { role: "user", content: process.argv.slice(2).join(" ") || "Which planet did I say I like, and what are its rings made of?" },
    ],
  });
  for await (const part of stream) {
    process.stdout.write(part.choices[0]?.delta.content ?? "");
    // `leash` is this gateway's addition to the usual fields.
    const { leash } = part as { leash?: { paid_usdc: number; vouchers: number } };
    if (part.usage && leash) console.log(`\n\n${part.usage.completion_tokens} tokens, ${leash.paid_usdc} USDC, ${leash.vouchers} vouchers`);
  }
} catch (e) {
  if (!(e instanceof OpenAI.APIError)) {
    if (!(e instanceof TypeError && e.message === "terminated")) throw e;
    console.error("\nThe gateway closed the connection before the answer ended");
    process.exit(1);
  }
  process.exitCode = 1;
  if (e instanceof OpenAI.APIConnectionError && !(e instanceof OpenAI.APIConnectionTimeoutError)) {
    console.error(`No gateway at ${baseURL}: run pnpm demo, then pnpm gateway`);
  } else if (e.status === 402) {
    console.error(`The leash refused: ${e.message.replace(/^402 (Pepe's leash refused to pay: )?/, "")}`);
  } else {
    // Any other refusal, or an answer that failed halfway (that one has no HTTP status).
    console.error(`\nThe gateway could not answer: ${e.message}`);
  }
}
