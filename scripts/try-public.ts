/**
 * `pnpm try-public open random 0.1 12 [pinned|thief]`: the live "try to break it" check, from the command line.
 * Exits 0 with the verdict (allowed or blocked), and 1 when there is none (bad arguments, testnet did not answer).
 */
import publicPepe from "../deployments/public-pepe.json" with { type: "json" };
import { parseTry, tryPay, type PublicPepe } from "../src/live/try.ts";

const [action = "open", to = "random", usdc = "0.1", wait = "12", key = "pinned"] = process.argv.slice(2);
try {
  const r = await tryPay(publicPepe as PublicPepe, parseTry({ action, to, usdc, wait, key }));
  console.log(`${r.allowed ? "ALLOWED" : "BLOCKED"}  ${r.by}\n  ${r.detail}\n  ${r.ms} ms`);
} catch (e) {
  console.error(`ERROR  no verdict: ${String((e as { message?: unknown } | undefined)?.message ?? e).split("\n")[0]}`);
  process.exitCode = 1;
}
