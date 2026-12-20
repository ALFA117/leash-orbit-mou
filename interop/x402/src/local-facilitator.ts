/**
 * The local facilitator: a fallback, never the default. It runs the official
 * @x402/stellar exact facilitator scheme with its own fresh testnet G key and
 * serves /supported, /verify and /settle over HTTP on 127.0.0.1.
 *
 *   pnpm facilitator        (port X402_FACILITATOR_PORT, default 9143)
 */
import express from "express";
import { x402Facilitator } from "@x402/core/facilitator";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/facilitator";
import { DEFAULT_MAX_FEE_STROOPS, FACILITATOR_PORT, NETWORK, RPC_URL, isMain } from "./config.ts";
import { listen } from "./http.ts";

export const LOCAL_LABEL = "local facilitator";

export interface LocalFacilitatorOptions {
  /** Secret (S...) of the facilitator's own G account, which pays the network fees. */
  secret: string;
  maxTransactionFeeStroops?: number;
  /** Called with every verify and settle result, for logs. */
  log?: (line: string) => void;
}

export function createLocalFacilitator(opts: LocalFacilitatorOptions) {
  const maxTransactionFeeStroops = opts.maxTransactionFeeStroops ?? DEFAULT_MAX_FEE_STROOPS;
  const signer = createEd25519Signer(opts.secret, NETWORK);
  const scheme = new ExactStellarScheme([signer], { rpcConfig: { url: RPC_URL }, maxTransactionFeeStroops });
  const facilitator = new x402Facilitator().register(NETWORK, scheme);
  const log = opts.log ?? ((line: string) => console.log(line));

  const app = express();
  app.use(express.json({ limit: "64kb" }));
  app.get("/supported", (_req, res) => {
    res.json(facilitator.getSupported());
  });
  const body = (raw: unknown): { paymentPayload: PaymentPayload; paymentRequirements: PaymentRequirements } | undefined => {
    const b = raw as { paymentPayload?: PaymentPayload; paymentRequirements?: PaymentRequirements } | undefined;
    return b?.paymentPayload && b.paymentRequirements ? { paymentPayload: b.paymentPayload, paymentRequirements: b.paymentRequirements } : undefined;
  };
  app.post("/verify", async (req, res) => {
    const b = body(req.body);
    if (!b) return void res.status(400).json({ isValid: false, invalidReason: "invalid_request" });
    const out = await facilitator.verify(b.paymentPayload, b.paymentRequirements);
    log(`[${LOCAL_LABEL}] verify: ${JSON.stringify(out)}`);
    res.json(out);
  });
  app.post("/settle", async (req, res) => {
    const b = body(req.body);
    if (!b) return void res.status(400).json({ success: false, errorReason: "invalid_request", transaction: "", network: NETWORK });
    const out = await facilitator.settle(b.paymentPayload, b.paymentRequirements);
    log(`[${LOCAL_LABEL}] settle: ${JSON.stringify(out)}`);
    res.json(out);
  });
  return { app, address: signer.address, maxTransactionFeeStroops };
}

if (isMain(import.meta.url)) {
  const { loadOrCreateKeys, fundWithFriendbot } = await import("./wallet.ts");
  const keys = loadOrCreateKeys(["facilitator"]);
  await fundWithFriendbot(keys.facilitator.publicKey);
  const max = Number(process.env.X402_MAX_FEE_STROOPS || DEFAULT_MAX_FEE_STROOPS);
  const f = createLocalFacilitator({ secret: keys.facilitator.secret, maxTransactionFeeStroops: max });
  await listen(f.app, FACILITATOR_PORT);
  console.log(`${LOCAL_LABEL} on http://127.0.0.1:${FACILITATOR_PORT} (stellar:testnet), fee payer ${f.address}, maxTransactionFeeStroops ${max}`);
}
