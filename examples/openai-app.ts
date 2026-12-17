/**
 * An ordinary app built with the official OpenAI SDK. The only change is `baseURL`:
 * the answer is paid per token on Stellar testnet, from Pepe's leashed account.
 *
 *   pnpm demo       (terminal 1: the provider)
 *   pnpm gateway    (terminal 2: Pepe pays)
 *   pnpm example    (terminal 3: this app)
 */
import OpenAI from "openai";

const ai = new OpenAI({
  baseURL: process.env.OPENAI_BASE_URL ?? "http://127.0.0.1:8788/v1",
  apiKey: process.env.LEASH_GATEWAY_KEY ?? "not-needed",
});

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
