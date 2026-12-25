/** What `pnpm reclaim` does: takes Pepe's money back from every provider it has a channel with. */
import type { Pepe } from "./pepe.ts";

export async function reclaimAll(
  pepe: Pick<Pepe, "reclaim"> & { a: { dep: { provider: string } }; book: Pick<Pepe["book"], "all"> },
  out: (s: string) => void = (s) => console.log(s),
  log: (s: string) => void = (s) => console.error(`· ${s}`),
  pollMs?: number,
): Promise<void> {
  const providers = new Set([pepe.a.dep.provider, ...pepe.book.all().map((c) => c.provider)]);
  let refunded = 0n;
  let done = 0;
  let nothing: unknown;
  let failed: unknown;
  for (const provider of providers) {
    try {
      const r = await pepe.reclaim(log, provider, pollMs);
      done++;
      refunded += r.refunded;
      for (const c of r.channels ?? [r]) {
        out(
          `channel ${c.channel}: ${Number(c.providerTook) / 1e7} USDC cashed by the provider while it could.` +
            `\nclose_start ${c.closeTx ?? "(already started)"}\nrefund      ${c.refundTx ?? "(not needed: the provider closed first and the rest came back then)"}`,
        );
      }
    } catch (e) {
      if ((e as Error).message === "Pepe has no channel with this provider") nothing ??= e;
      else {
        failed ??= e;
        log(`provider ${provider}: ${(e as Error).message.split("\n")[0]}`);
      }
    }
  }
  if (done) out(`${Number(refunded) / 1e7} USDC back to Pepe in all.`);
  if (failed) throw failed;
  if (!done) throw nothing;
}
