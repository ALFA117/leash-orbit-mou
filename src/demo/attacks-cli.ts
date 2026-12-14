/** `pnpm attacks`: runs every attack against testnet and prints what stopped it. Needs `pnpm provider` running. */
import { loadActors } from "../lib/actors.ts";
import { Pepe } from "../agent/pepe.ts";
import { ATTACKS } from "./attacks.ts";

const a = loadActors();
const c = await new Pepe(a).ensureChannel(5_000_000n, undefined, (s) => console.log(`· ${s}`));
const ctx = { channel: c.channel, commitmentSecretHex: c.commitmentSecretHex, providerUrl: process.env.PROVIDER_URL ?? "ws://localhost:8787" };
let held = 0;
for (const atk of ATTACKS) {
  const r = await atk.run(a, ctx);
  if (r.blocked) held++;
  console.log(`${r.blocked ? "BLOCKED" : "NOT BLOCKED"}  [${r.who}] ${r.title}\n          by ${r.by}\n          ${r.detail}\n`);
}
console.log(`${held}/${ATTACKS.length} attacks blocked`);
process.exit(held === ATTACKS.length ? 0 : 1);
