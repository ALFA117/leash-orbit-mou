/**
 * `pnpm reclaim`: the provider vanished. Pepe closes its channel alone and takes
 * back whatever the provider did not cash during the refund waiting period.
 */
import { loadActors } from "../lib/actors.ts";
import { Pepe } from "./pepe.ts";

const pepe = new Pepe(loadActors());
const r = await pepe.reclaim((s) => console.error(`· ${s}`));
console.log(
  `channel ${r.channel}: ${Number(r.refunded) / 1e7} USDC back to Pepe, ${Number(r.providerTook) / 1e7} USDC cashed by the provider while it could.` +
    `\nclose_start ${r.closeTx ?? "(already started)"}\nrefund      ${r.refundTx ?? "(not needed: the provider closed first and the rest came back then)"}`,
);
