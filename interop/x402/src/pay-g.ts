/**
 * Gate A: a fresh G account pays the local seller 0.01 testnet USDC over x402
 * (@x402/fetch, exact scheme on stellar:testnet). The public facilitator is
 * tried first; if it fails, its exact error is printed and the same payment is
 * made through the local facilitator. The settlement is confirmed on Horizon.
 *
 *   pnpm pay-g                         public first, local as fallback
 *   X402_FACILITATOR=local pnpm pay-g  local facilitator only
 */
import type { Server } from "node:http";
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import {
  COMMITTED_RESULT_FILE,
  DEFAULT_MAX_FEE_STROOPS,
  FACILITATOR_PORT,
  MAX_FEE_STROOPS,
  NETWORK,
  PAID_ROUTE,
  RESULT_FILE,
  RPC_URL,
  SELLER_PORT,
  expertTx,
  facilitatorChoice,
  facilitatorLabel,
  facilitatorUrl,
  isMain,
  type FacilitatorChoice,
} from "./config.ts";
import { close, listen } from "./http.ts";
import { createLocalFacilitator } from "./local-facilitator.ts";
import { earlierRuns, recordResult } from "./result.ts";
import { createSeller } from "./seller.ts";
import { setup } from "./setup.ts";
import { balances, horizonTx, loadOrCreateKeys } from "./wallet.ts";

export interface Attempt {
  facilitator: string;
  ok: boolean;
  status?: number;
  body?: unknown;
  settlement?: { success: boolean; transaction: string; network: string; payer?: string; errorReason?: string };
  error?: string;
  log: string[];
}

async function attempt(choice: FacilitatorChoice): Promise<Attempt> {
  const keys = loadOrCreateKeys(["merchant", "client", "facilitator"]);
  const log: string[] = [];
  const say = (line: string) => {
    log.push(line);
    console.log(`  ${line}`);
  };
  const servers: Server[] = [];
  try {
    if (choice.kind === "local") {
      const f = createLocalFacilitator({ secret: keys.facilitator.secret, maxTransactionFeeStroops: MAX_FEE_STROOPS, log: say });
      servers.push(await listen(f.app, choice.port));
      say(`local facilitator up on ${facilitatorUrl(choice)}, fee payer ${f.address}, maxTransactionFeeStroops ${f.maxTransactionFeeStroops}`);
    }
    servers.push(await listen(createSeller({ payTo: keys.merchant.publicKey, facilitatorUrl: facilitatorUrl(choice), log: say }), SELLER_PORT));
    const url = `http://127.0.0.1:${SELLER_PORT}${PAID_ROUTE}`;

    const unpaid = await fetch(url);
    say(`unpaid GET ${PAID_ROUTE}: HTTP ${unpaid.status}`);

    const signer = createEd25519Signer(keys.client.secret, NETWORK);
    const client = new x402Client().register(NETWORK, new ExactStellarScheme(signer, { url: RPC_URL }));
    const pay = wrapFetchWithPayment(fetch, client);
    const res = await pay(url);
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    const header = res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("X-PAYMENT-RESPONSE");
    const settlement = header ? (decodePaymentResponseHeader(header) as Attempt["settlement"]) : undefined;
    say(`paid GET ${PAID_ROUTE}: HTTP ${res.status}`);
    return { facilitator: facilitatorLabel(choice), ok: res.status === 200 && settlement?.success === true, status: res.status, body, settlement, log };
  } catch (e) {
    const err = e as Error & { cause?: unknown };
    const msg = `${err.name}: ${err.message}${err.cause ? ` (cause: ${String((err.cause as Error).message ?? err.cause)})` : ""}`;
    say(`error: ${msg}`);
    return { facilitator: facilitatorLabel(choice), ok: false, error: msg, log };
  } finally {
    for (const s of servers.reverse()) await close(s);
  }
}

export async function gateA() {
  console.log("Gate A: a fresh G account pays 0.01 testnet USDC over x402 (stellar:testnet)");
  const setupTxs = await setup();
  const keys = loadOrCreateKeys(["merchant", "client"]);
  const before = await balances(keys.merchant.publicKey);

  const first = facilitatorChoice();
  const section = first.kind === "local" ? "gateA_localFacilitator" : "gateA";
  const attempts: Attempt[] = [];
  console.log(`\nTrying the ${facilitatorLabel(first)}`);
  attempts.push(await attempt(first));
  if (!attempts[0]?.ok && first.kind === "public") {
    console.log(`\nThe public facilitator did not report a settlement. Exact outcome above. It may still have paid (it once settled and answered 504), so this can be a second 0.01 USDC. Falling back to the local facilitator.`);
    const local: FacilitatorChoice = { kind: "local", port: FACILITATOR_PORT };
    console.log(`Trying the ${facilitatorLabel(local)}`);
    attempts.push(await attempt(local));
  }
  const won = attempts.find((a) => a.ok);
  if (!won?.settlement) {
    recordResult(section, { date: new Date().toISOString(), settled: false, attempts: attempts.map(({ log: _log, ...a }) => a), earlierRuns: earlierRuns(section) });
    throw new Error("Gate A failed: no facilitator settled the payment");
  }

  const hash = won.settlement.transaction;
  const onChain = await horizonTx(hash);
  const after = await balances(keys.merchant.publicKey);
  console.log(`\nSettled by the ${won.facilitator}`);
  console.log(`  transaction ${hash}`);
  console.log(`  Horizon testnet: successful=${onChain.successful}, ledger ${onChain.ledger}, ${onChain.created_at}`);
  console.log(`  fee_charged ${onChain.fee_charged} stroops (paid by ${onChain.fee_account ?? onChain.source_account}, not by the payer)`);
  console.log(`  merchant USDC ${before.usdc} -> ${after.usdc}`);
  console.log(`  ${expertTx(hash)}`);
  console.log(`  paid response: ${JSON.stringify(won.body)}`);
  if (!onChain.successful) throw new Error(`Horizon reports ${hash} as failed`);

  recordResult(section, {
    date: onChain.created_at,
    settled: true,
    facilitator: won.facilitator,
    payer: keys.client.publicKey,
    merchant: keys.merchant.publicKey,
    amount: "100000",
    asset: "USDC (CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA)",
    transaction: hash,
    explorer: expertTx(hash),
    horizon: { successful: onChain.successful, ledger: onChain.ledger, fee_charged_stroops: Number(onChain.fee_charged), fee_source: onChain.fee_account ?? onChain.source_account },
    facilitatorFeeCeilingStroops:
      won.facilitator.startsWith("local")
        ? { value: MAX_FEE_STROOPS, source: "local facilitator's maxTransactionFeeStroops (X402_MAX_FEE_STROOPS, default 50000)" }
        : { value: DEFAULT_MAX_FEE_STROOPS, source: "default of @x402/stellar 2.34.0 ExactStellarScheme (facilitator); the public facilitator does not publish its own setting" },
    merchantUsdc: { before: before.usdc, after: after.usdc },
    paidResponse: won.body,
    attempts: attempts.map(({ log: _log, ...a }) => ({ ...a, body: a.ok ? "(see paidResponse)" : a.body })),
    setupTransactions: setupTxs,
    earlierRuns: earlierRuns(section),
  });
  console.log(`Run recorded in ${RESULT_FILE}${RESULT_FILE === COMMITTED_RESULT_FILE ? " (the committed record)" : " (set X402_RECORD=1 to update the committed result-testnet.json)"}`);
  return { hash, onChain };
}

if (isMain(import.meta.url)) {
  await gateA();
}
