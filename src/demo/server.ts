/**
 * `pnpm demo`: one process with the provider (WebSocket), Pepe, and a web page
 * at http://localhost:8787 that streams paid tokens and fires the attacks.
 * The routes live in `app.ts`.
 */
import type { IncomingMessage } from "node:http";
import { WebSocketServer } from "ws";
import { pickLlm } from "../lib/llm.ts";
import { describePrice, inputPriceFromEnv, maxInputTokensFromEnv, priceFromEnv } from "../lib/price.ts";
import { loadActors } from "../lib/actors.ts";
import { Provider } from "../provider/provider.ts";
import { Pepe } from "../agent/pepe.ts";
import { createDemo, type Demo, type DemoProvider } from "./app.ts";

const PORT = Number(process.env.PORT ?? 8787);
// The demo signs with Pepe's keys, so it only listens on this machine unless HOST says otherwise.
const HOST = process.env.HOST ?? "127.0.0.1";
const a = loadActors();
// PRICE_PER_TOKEN is what the providers ask; MAX_PRICE_PER_TOKEN is the most Pepe pays. Both default to 1000 base units.
const pricePerToken = priceFromEnv("PRICE_PER_TOKEN");
// Prompts: capped by MAX_INPUT_TOKENS and free unless INPUT_PRICE_PER_TOKEN is set (Pepe refuses more than MAX_INPUT_PRICE_PER_TOKEN).
const input = { maxInputTokens: maxInputTokensFromEnv("MAX_INPUT_TOKENS"), inputPricePerToken: inputPriceFromEnv("INPUT_PRICE_PER_TOKEN") };
const pepe = new Pepe(a, priceFromEnv("MAX_PRICE_PER_TOKEN"), inputPriceFromEnv("MAX_INPUT_PRICE_PER_TOKEN"));
console.log(`· providers ask ${describePrice(pricePerToken)}; Pepe pays at most ${describePrice(pepe.maxPricePerToken)}`);
// Set below; the providers only call these after the server is up.
let demo: Demo;
const cashed = (label: string) => (_channel: string, amount: bigint, tx: { hash: string }) =>
  demo.recordTx(`${label} saw Pepe's close and cashed its last voucher (${Number(amount) / 1e7} USDC)`, tx.hash);
const verified = () => void demo.stats.vouchersVerified++;
const provider = new Provider(a.dep, a.provider, { onVoucher: verified, onCashed: cashed("Provider A") }, await pickLlm(), undefined, { pricePerToken, ...input });
// Every provider the owner approved gets its own WebSocket path. One daily budget covers them all.
const providers: DemoProvider[] = [
  { id: "a", label: "Provider A", path: "/", p: provider },
  ...(a.provider2 ? [{ id: "b", label: "Provider B", path: "/b", p: new Provider(a.dep, a.provider2, { onVoucher: verified, onCashed: cashed("Provider B") }, provider.llm, undefined, { pricePerToken, ...input }) }] : []),
];
demo = createDemo({ a, pepe, providers, port: PORT, host: HOST });
// Each provider watches its channels and cashes its last voucher if Pepe starts a close.
for (const x of providers) x.p.watch();
// An open whose answer was lost before a restart shows up on the page without waiting for a question.
await pepe.reconcile(undefined, (s) => console.log(`· ${s}`)).catch((e: unknown) => console.log(`· could not check pending channels: ${(e as Error).message}`));

new WebSocketServer({ server: demo.http, verifyClient: (info: { req: IncomingMessage }) => demo.sameSite(info.req) }).on("connection", (ws, req) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  (providers.find((x) => x.path === path) ?? providers[0]!).p.handle(ws);
});
demo.http.listen(PORT, HOST, () => {
  console.log(`Leash Orbit Mou demo on http://localhost:${PORT}`);
  console.log(`model: ${provider.llm.name}`);
});
