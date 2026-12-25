/**
 * The body of `pnpm agent`, apart from the entry point so a test can run it without the network.
 * It checks that the provider answers before it loads keys or touches a channel, so a wrong
 * PROVIDER_URL (or no demo running) locks no deposit.
 */
import { checkProvider } from "../lib/cli.ts";
import { describePrice } from "../lib/price.ts";
import { printable } from "../lib/protocol.ts";
import { type AskEvents, type AskResult, PartlyPaidError, type SavedChannel } from "./pepe.ts";

/** The part of Pepe this command uses. */
export interface AgentPepe {
  maxPricePerToken: bigint;
  expectedPrice(): bigint;
  expectedInputCost(prompt: string): bigint;
  ensureChannel(deposit: bigint, provider: string | undefined, log: (s: string) => void, atLeast?: bigint): Promise<SavedChannel>;
  ask(url: string, c: SavedChannel, prompt: string, maxTokens: number, ev: AskEvents): Promise<AskResult>;
}

export interface AgentRun {
  url: string;
  prompt: string;
  maxTokens: number;
  deposit: bigint;
  /** Builds Pepe (loads keys). Called only after the provider answered. */
  pepe: () => AgentPepe;
  check?: (url: string) => Promise<void>;
  log?: (s: string) => void;
  write?: (s: string) => void;
}

export async function runAgent(o: AgentRun): Promise<AskResult> {
  const log = o.log ?? ((s: string) => console.error(s));
  const out = o.write ?? ((s: string) => process.stdout.write(s));
  // The provider's text goes to a terminal: without its control codes it cannot clear the screen or fake a line.
  const write = (s: string) => out(printable(s));
  await (o.check ?? checkProvider)(o.url);
  const pepe = o.pepe();
  log(`· Pepe pays at most ${describePrice(pepe.maxPricePerToken)}`);
  // As in the gateway: enough for the whole answer and the prompt, so a nearly empty channel is topped
  // up. Never more than one deposit: Pepe's caps can be far above the real price, and a high cap must
  // not add a deposit on every run.
  const need = BigInt(o.maxTokens) * pepe.expectedPrice() + pepe.expectedInputCost(o.prompt);
  const c = await pepe.ensureChannel(o.deposit, undefined, (s) => log(`· ${s}`), need < o.deposit ? need : o.deposit);
  let signTotal = 0;
  const t0 = performance.now();
  const r = await pepe
    .ask(o.url, c, o.prompt, o.maxTokens, {
      onText: (t) => write(t),
      onVoucher: (_a, _t, ms) => (signTotal += ms),
    })
    .catch((e: unknown) => {
      if (e instanceof PartlyPaidError) log(`\n· the answer failed after ${e.partial.tokens} tokens; ${Number(e.partial.paid) / 1e7} USDC was paid for them${e.partial.settled ? ` and ${Number(e.partial.settled) / 1e7} USDC for earlier unpaid tokens` : ""}`);
      throw e;
    });
  const secs = (performance.now() - t0) / 1000;
  log(
    `\n· ${r.tokens} tokens, ${r.vouchers} vouchers signed off-chain (avg ${(signTotal / Math.max(1, r.vouchers)).toFixed(2)} ms), ` +
      `paid ${Number(r.paid) / 1e7} USDC${r.settled ? ` (also settled ${Number(r.settled) / 1e7} USDC of earlier unpaid tokens)` : ""} in ${secs.toFixed(1)} s, 0 on-chain txs for this answer. model: ${printable(r.model)}`,
  );
  return r;
}
