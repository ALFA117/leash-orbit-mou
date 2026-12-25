/**
 * A leashed smart account (C address) pays the local seller over x402.
 *
 * Which account pays is read from a leash file (account, agent key file, rule
 * id, guard, verifier, merchant, expected outcome). The default is public Pepe on
 * channel-guard v6: its agent key is published on purpose, so the payment settles
 * for real (0.01 testnet USDC to the approved merchant) with no key of your own.
 * Pointing at another file is the only change needed to pay from another account:
 *
 *   pnpm pay-leashed                               leash/public-pepe-v6.json
 *   pnpm pay-leashed leash/public-pepe-v5.json     the older guard, which refuses (#4110)
 *   pnpm pay-leashed path/to/leash.json            another deployment
 *   X402_LEASH=path/to/leash.json pnpm pay-leashed
 *   X402_FACILITATOR=local pnpm pay-leashed        seller uses the local facilitator
 *
 * Three steps, each recorded:
 *  1. the full x402 flow (@x402/fetch with the leashed ClientStellarSigner);
 *  2. the same signed transfer sent to the /verify endpoint of the public
 *     facilitator and of the local facilitator (verify simulates; nothing is sent);
 *  3. an RPC simulateTransaction of that transfer in enforcing mode, which runs
 *     the account's __check_auth and its policies, to measure the fee or to name
 *     the contract that refused.
 */
import type { Server } from "node:http";
import { basename, join } from "node:path";
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import {
  FACILITATOR_PORT,
  MAX_FEE_STROOPS,
  NETWORK,
  PAID_ROUTE,
  PKG_DIR,
  COMMITTED_RESULT_FILE,
  PUBLIC_FACILITATOR,
  RESULT_FILE,
  RPC_URL,
  SELLER_PORT,
  expertTx,
  facilitatorChoice,
  facilitatorLabel,
  facilitatorUrl,
  isMain,
} from "./config.ts";
import { describeCode, guardVerdict, type GuardVerdict } from "./guard-codes.ts";
import { close, listen } from "./http.ts";
import { createLocalFacilitator } from "./local-facilitator.ts";
import { leashedSigner, leashedTransfer, loadLeash, simulateEnforcing, type EnforcingSimulation, type Leash } from "./leashed.ts";
import { recordResult } from "./result.ts";
import { createSeller } from "./seller.ts";
import { ensureUsdcTrustline, findBySignedEntry, fundWithFriendbot, horizonTx, keypair, loadOrCreateKeys, type HorizonTx } from "./wallet.ts";

/** Public Pepe on channel-guard v6: settles, with a key that is public on purpose. */
export const DEFAULT_LEASH = join(PKG_DIR, "leash", "public-pepe-v6.json");
/** Public Pepe on channel-guard v5, kept as history: refused with #4110. */
export const V5_LEASH = join(PKG_DIR, "leash", "public-pepe-v5.json");
/** Inclusion fee the @x402/stellar 2.34.0 facilitator adds to the resource fee before comparing with its ceiling. */
export const DEFAULT_INCLUSION_FEE_STROOPS = 100;

export function leashFile(argv = process.argv.slice(2), env = process.env.X402_LEASH): string {
  return argv[0] ?? env ?? DEFAULT_LEASH;
}

export interface FlowOutcome {
  facilitator: string;
  status?: number;
  settled: boolean;
  settlement?: { success: boolean; transaction: string; network: string; payer?: string; errorReason?: string };
  body?: unknown;
  error?: string;
}

export interface VerifyOutcome {
  facilitator: string;
  status: number;
  body: unknown;
}

export interface FeeMeasure {
  measured: boolean;
  minResourceFeeStroops?: number;
  inclusionFeeStroops: number;
  totalStroops?: number;
  ceilingStroops: number;
  underCeiling?: boolean;
  why?: string;
}

/** Fee check of the facilitator: resource fee + inclusion fee must stay under the ceiling (default: the local facilitator's, X402_MAX_FEE_STROOPS). */
export function feeMeasure(sim: EnforcingSimulation, ceiling = MAX_FEE_STROOPS, inclusion = DEFAULT_INCLUSION_FEE_STROOPS): FeeMeasure {
  if (!sim.ok || sim.minResourceFee === undefined) {
    return {
      measured: false,
      inclusionFeeStroops: inclusion,
      ceilingStroops: ceiling,
      why: "the enforcing simulation failed, so there is no resource fee to compare (the payment is refused before any fee is computed)",
    };
  }
  const total = sim.minResourceFee + inclusion;
  return { measured: true, minResourceFeeStroops: sim.minResourceFee, inclusionFeeStroops: inclusion, totalStroops: total, ceilingStroops: ceiling, underCeiling: total <= ceiling };
}

/** Does what happened match what the leash file says this deployment should do? */
export function matchesExpectation(leash: Pick<Leash, "expect">, settled: boolean, verdict: GuardVerdict): { ok: boolean; why: string } {
  const exp = leash.expect;
  if (!exp) return { ok: true, why: "no expectation in the leash file" };
  if (exp.outcome === "settled") return settled ? { ok: true, why: "settled as expected" } : { ok: false, why: `expected a settlement, got ${verdict.byGuard ? describeCode(verdict.code) : "no settlement"}` };
  if (settled) return { ok: false, why: `expected refusal #${exp.code} ${exp.name}, but the payment settled` };
  if (verdict.byGuard && verdict.code === exp.code) return { ok: true, why: `refused by channel-guard with #${exp.code} ${exp.name}, as expected` };
  return { ok: false, why: `expected #${exp.code} ${exp.name} from channel-guard, got ${describeCode(verdict.code)} from ${verdict.contract ?? "nobody"}` };
}

/** Money moved but the x402 exchange did not finish: never "as expected", and never "no settlement". */
export function lostAnswer(leash: Pick<Leash, "expect">, hash: string): { ok: boolean; why: string } {
  const refusal = leash.expect?.outcome === "refused" ? ` (expected refusal #${leash.expect.code} ${leash.expect.name})` : "";
  return { ok: false, why: `the payment settled on chain (${hash}) but the facilitator's answer was lost, so the seller did not serve the page${refusal}. Running again pays again` };
}

function errorText(e: unknown): string {
  const err = e as Error & { cause?: unknown };
  const cause = err.cause ? ` (cause: ${String((err.cause as Error).message ?? err.cause)})` : "";
  return `${err.name}: ${err.message}${cause}`;
}

async function postVerify(url: string, payload: PaymentPayload, requirements: PaymentRequirements): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${url}/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ x402Version: payload.x402Version, paymentPayload: payload, paymentRequirements: requirements }),
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

export async function payLeashed(file = leashFile()) {
  const leash = loadLeash(file);
  console.log(`Leashed x402 payer: ${leash.label}`);
  console.log(`  account ${leash.account}, rule ${leash.ruleId}, guard ${leash.guard}`);
  console.log(`  agent public key ${leash.agentPublicHex}`);

  const choice = facilitatorChoice();
  let merchant = leash.merchant;
  if (!merchant) {
    const fresh = loadOrCreateKeys(["merchant"]).merchant;
    await fundWithFriendbot(fresh.publicKey);
    await ensureUsdcTrustline(keypair(fresh));
    merchant = fresh.publicKey;
  }
  const facilitator = loadOrCreateKeys(["facilitator"]).facilitator;
  // Verify only simulates. The local facilitator's account must exist only when it settles.
  if (choice.kind === "local") await fundWithFriendbot(facilitator.publicKey);
  const local = { kind: "local", port: FACILITATOR_PORT } as const;
  const lines: string[] = [];
  const say = (line: string) => {
    lines.push(line);
    console.log(`  ${line}`);
  };

  const servers: Server[] = [];
  try {
    const lf = createLocalFacilitator({ secret: facilitator.secret, maxTransactionFeeStroops: MAX_FEE_STROOPS, log: say });
    servers.push(await listen(lf.app, local.port));
    say(`local facilitator up on ${facilitatorUrl(local)}, maxTransactionFeeStroops ${lf.maxTransactionFeeStroops}`);
    servers.push(await listen(createSeller({ payTo: merchant, facilitatorUrl: facilitatorUrl(choice), log: say, ...(leash.price ? { priceUnits: BigInt(leash.price) } : {}) }), SELLER_PORT));
    const url = `http://127.0.0.1:${SELLER_PORT}${PAID_ROUTE}`;
    console.log(`\nSeller ${url} pays to ${merchant}, ${facilitatorLabel(choice)}`);

    // 1. the full x402 flow
    console.log("\n1. x402 flow (@x402/fetch, leashed ClientStellarSigner)");
    const flow: FlowOutcome = { facilitator: facilitatorLabel(choice), settled: false };
    let signedEntry: string | undefined;
    try {
      const signer = leashedSigner(leash, (entry) => {
        signedEntry = entry;
      });
      const client = new x402Client().register(NETWORK, new ExactStellarScheme(signer, { url: RPC_URL }));
      const res = await wrapFetchWithPayment(fetch, client)(url);
      flow.status = res.status;
      const text = await res.text();
      try {
        flow.body = JSON.parse(text);
      } catch {
        flow.body = text;
      }
      const header = res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("X-PAYMENT-RESPONSE");
      if (header) flow.settlement = decodePaymentResponseHeader(header) as FlowOutcome["settlement"];
      flow.settled = res.status === 200 && flow.settlement?.success === true;
      say(`HTTP ${res.status}${flow.settlement ? ` settlement ${JSON.stringify(flow.settlement)}` : ""}`);
    } catch (e) {
      flow.error = errorText(e);
      say(`error: ${flow.error}`);
    }

    // 2. the same transfer straight to each facilitator's /verify
    console.log("\n2. the signed transfer sent to /verify (simulation only, nothing is submitted)");
    const unpaid = await fetch(url);
    const header = unpaid.headers.get("PAYMENT-REQUIRED");
    if (unpaid.status !== 402 || !header) throw new Error(`seller did not answer 402 with PAYMENT-REQUIRED (HTTP ${unpaid.status})`);
    const required = decodePaymentRequiredHeader(header);
    const requirements = required.accepts[0];
    if (!requirements) throw new Error("seller offered no payment requirements");
    const signed = await leashedTransfer(leash, requirements.payTo, BigInt(requirements.amount));
    const payload: PaymentPayload = { x402Version: required.x402Version, resource: required.resource, accepted: requirements, payload: { transaction: signed.transaction } };
    const verifies: VerifyOutcome[] = [];
    const publicUrl = choice.kind === "public" ? choice.url : PUBLIC_FACILITATOR;
    for (const [label, base] of [
      [`public facilitator (${publicUrl})`, publicUrl],
      [`local facilitator (${facilitatorUrl(local)})`, facilitatorUrl(local)],
    ] as const) {
      try {
        const out = await postVerify(base, payload, requirements);
        verifies.push({ facilitator: label, ...out });
        say(`${label}: HTTP ${out.status} ${JSON.stringify(out.body)}`);
      } catch (e) {
        verifies.push({ facilitator: label, status: 0, body: errorText(e) });
        say(`${label}: ${errorText(e)}`);
      }
    }

    // 3. who refused: enforcing simulation through RPC
    console.log("\n3. RPC simulateTransaction in enforcing mode (runs __check_auth and channel-guard)");
    const sim = await simulateEnforcing(signed.transaction);
    const verdict = guardVerdict(sim.errors, leash.guard);
    if (sim.ok) say(`simulation succeeded; contract events: ${JSON.stringify(sim.events)}`);
    else say(`simulation failed: ${sim.error}; contract errors (innermost first): ${JSON.stringify(sim.errors)}`);
    if (verdict.byGuard) say(`refused by channel-guard ${leash.guard}: ${describeCode(verdict.code)}`);
    else if (sim.ok) say(`allowed by channel-guard ${leash.guard}`);
    else say(`not a channel-guard refusal (${describeCode(verdict.code)})`);

    const fee = feeMeasure(sim, lf.maxTransactionFeeStroops);
    say(fee.measured ? `resource fee ${fee.minResourceFeeStroops} + inclusion ${fee.inclusionFeeStroops} = ${fee.totalStroops} stroops vs the local facilitator's ceiling ${fee.ceilingStroops}` : `fee: not measurable here, ${fee.why}`);

    let horizon: { successful: boolean; ledger: number; fee_charged_stroops: number } | undefined;
    if (flow.settled && flow.settlement) {
      const tx = await horizonTx(flow.settlement.transaction);
      horizon = { successful: tx.successful, ledger: tx.ledger, fee_charged_stroops: Number(tx.fee_charged) };
      say(`settled: ${flow.settlement.transaction} on Horizon testnet successful=${tx.successful}, fee_charged ${tx.fee_charged} stroops, ${expertTx(flow.settlement.transaction)}`);
    }
    // The seller answered but reported no settlement. The facilitator may still have settled and lost its answer.
    let lost: HorizonTx | undefined;
    let unknown = false;
    if (!flow.settled && flow.status !== undefined && signedEntry) {
      say("no settlement reported; looking for this signed payment on Horizon");
      try {
        lost = await findBySignedEntry(merchant, signedEntry);
        say(lost ? `found: ${lost.hash} successful=${lost.successful}, ${expertTx(lost.hash)}` : "not found on Horizon yet; it can still settle until the signature expires (about 60 s), so check before running again");
      } catch {
        unknown = true;
        say(`could not check Horizon: the payment may have settled. Look at ${leash.account} on stellar.expert before running again`);
      }
    }
    const check = unknown ? { ok: false, why: "outcome unknown: the seller reported no settlement and Horizon did not answer" } : lost?.successful ? lostAnswer(leash, lost.hash) : matchesExpectation(leash, flow.settled && horizon?.successful === true, verdict);
    console.log(`\n${check.ok ? "As expected" : "NOT as expected"}: ${check.why}`);

    recordResult(`leashed_${basename(leash.file, ".json")}`, {
      date: new Date().toISOString(),
      label: leash.label,
      account: leash.account,
      ruleId: leash.ruleId,
      guard: leash.guard,
      merchant,
      amount: requirements.amount,
      expected: leash.expect ?? null,
      asExpected: check.ok,
      why: check.why,
      x402Flow: flow,
      facilitatorVerify: verifies,
      enforcingSimulation: { ok: sim.ok, error: sim.error, contractErrors: sim.errors, events: sim.events, verdict },
      fee,
      ...(horizon && flow.settlement ? { settlement: { transaction: flow.settlement.transaction, explorer: expertTx(flow.settlement.transaction), horizon } } : {}),
      ...(lost ? { foundOnHorizonOnly: { transaction: lost.hash, explorer: expertTx(lost.hash), horizon: { successful: lost.successful, ledger: lost.ledger, fee_charged_stroops: Number(lost.fee_charged) } } } : {}),
    });
    console.log(`Run recorded in ${RESULT_FILE}${RESULT_FILE === COMMITTED_RESULT_FILE ? " (the committed record)" : " (set X402_RECORD=1 to update the committed result-testnet.json)"}`);
    if (!check.ok) process.exitCode = 1;
    return { flow, verifies, sim, verdict, fee, check };
  } finally {
    for (const s of servers.reverse()) await close(s);
  }
}

if (isMain(import.meta.url)) {
  await payLeashed();
}
