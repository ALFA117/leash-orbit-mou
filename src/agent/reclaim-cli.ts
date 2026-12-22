/**
 * `pnpm reclaim`: the provider vanished. Pepe closes its channel alone and takes
 * back whatever the provider did not cash during the refund waiting period.
 * Every channel Pepe has to the provider that is not closed yet is reclaimed.
 */
import { loadAgent } from "../lib/actors.ts";
import { Pepe } from "./pepe.ts";

const pepe = new Pepe(loadAgent());
const r = await pepe.reclaim((s) => console.error(`· ${s}`));
for (const c of r.channels ?? [r]) {
  console.log(
    `channel ${c.channel}: ${Number(c.providerTook) / 1e7} USDC cashed by the provider while it could.` +
      `\nclose_start ${c.closeTx ?? "(already started)"}\nrefund      ${c.refundTx ?? "(not needed: the provider closed first and the rest came back then)"}`,
  );
}
console.log(`${Number(r.refunded) / 1e7} USDC back to Pepe in all.`);
