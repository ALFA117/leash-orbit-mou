/**
 * Fresh testnet identities for the x402 run (idempotent):
 *  - merchant: friendbot + USDC trustline (receives the payments)
 *  - client: friendbot + USDC trustline + swap of testnet XLM into testnet USDC (the G payer)
 *  - facilitator: friendbot (pays the fees, only when the local facilitator is used)
 *
 *   pnpm setup
 */
import { isMain, redact } from "./config.ts";
import { balances, ensureUsdcTrustline, fundWithFriendbot, keypair, loadOrCreateKeys, swapXlmForUsdc } from "./wallet.ts";

export interface SetupTx {
  role: string;
  what: string;
  hash: string;
}

/** Make sure every role exists and the client holds at least `minUsdc` testnet USDC. */
export async function setup(minUsdc = 0.5, log: (line: string) => void = console.log): Promise<SetupTx[]> {
  const keys = loadOrCreateKeys(["merchant", "client", "facilitator"]);
  const sent: SetupTx[] = [];
  for (const role of ["merchant", "client", "facilitator"] as const) {
    const k = keys[role];
    log(`${role}: ${k.publicKey} (secret ${redact(k.secret)} in data/keys.json)`);
    const funded = await fundWithFriendbot(k.publicKey);
    if (funded) sent.push({ role, what: "friendbot funding", hash: funded });
  }
  for (const role of ["merchant", "client"] as const) {
    const h = await ensureUsdcTrustline(keypair(keys[role]));
    if (h) sent.push({ role, what: "USDC trustline", hash: h });
  }
  const usdc = Number((await balances(keys.client.publicKey)).usdc ?? "0");
  if (usdc < minUsdc) {
    // About 2 USDC per testnet XLM on the testnet DEX when this was written; destMin keeps us honest.
    const h = await swapXlmForUsdc(keypair(keys.client), "5", "1");
    sent.push({ role: "client", what: "path payment strict send 5 XLM -> USDC", hash: h });
  }
  for (const s of sent) log(`  sent ${s.what} (${s.role}): ${s.hash}`);
  for (const role of ["merchant", "client", "facilitator"] as const) {
    const b = await balances(keys[role].publicKey);
    log(`${role} balances: ${b.xlm} XLM, ${b.usdc ?? "no trustline"} USDC`);
  }
  return sent;
}

if (isMain(import.meta.url)) {
  await setup();
}
