/**
 * Local x402 seller: Express on 127.0.0.1 with one paid route, GET /x402/summary,
 * priced 0.01 testnet USDC on stellar:testnet, guarded by @x402/express.
 *
 *   pnpm seller                         public facilitator (https://www.x402.org/facilitator)
 *   X402_FACILITATOR=local pnpm seller  local facilitator on X402_FACILITATOR_PORT (run `pnpm facilitator` first)
 */
import express from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactStellarScheme } from "@x402/stellar/exact/server";
import {
  NETWORK,
  PAID_ROUTE,
  PRICE_UNITS,
  SELLER_PORT,
  USDC_SAC,
  facilitatorChoice,
  facilitatorLabel,
  facilitatorUrl,
  isMain,
} from "./config.ts";
import { listen } from "./http.ts";

export interface SellerOptions {
  /** Merchant G account (with a USDC trustline) that receives the payment. */
  payTo: string;
  facilitatorUrl: string;
  /** Price in USDC base units (7 decimals). Default 0.01 USDC. */
  priceUnits?: bigint;
  /** Receives one line per facilitator verify/settle outcome. */
  log?: (line: string) => void;
}

export function createSeller(opts: SellerOptions): express.Express {
  const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: opts.facilitatorUrl })).register(
    NETWORK,
    new ExactStellarScheme(),
  );
  const log = opts.log ?? ((line: string) => console.log(line));
  const describe = (e: Error) => JSON.stringify({ ...e, name: e.name, message: e.message });
  resourceServer
    .onAfterVerify(async (c) => log(`[seller] facilitator verify: ${JSON.stringify(c.result)}`))
    .onVerifyFailure(async (c) => log(`[seller] facilitator verify failed: ${describe(c.error)}`))
    .onAfterSettle(async (c) => log(`[seller] facilitator settle: ${JSON.stringify(c.result)}`))
    .onSettleFailure(async (c) => log(`[seller] facilitator settle failed: ${describe(c.error)}${c.result ? ` ${JSON.stringify(c.result)}` : ""}`));
  const price = (opts.priceUnits ?? PRICE_UNITS).toString();
  const app = express();
  app.get("/health", (_req, res) => {
    res.json({ ok: true, network: NETWORK, payTo: opts.payTo, facilitator: opts.facilitatorUrl });
  });
  app.use(
    paymentMiddleware(
      {
        [`GET ${PAID_ROUTE}`]: {
          accepts: {
            scheme: "exact",
            network: NETWORK,
            payTo: opts.payTo,
            price: { asset: USDC_SAC, amount: price },
            maxTimeoutSeconds: 60,
          },
          description: "A short summary of Leash Orbit Mou (testnet demo content).",
          mimeType: "application/json",
        },
      },
      resourceServer,
    ),
  );
  app.get(PAID_ROUTE, (_req, res) => {
    res.json({
      summary:
        "Leash Orbit Mou: an AI agent pays per token for answers over Stellar payment channels, from a smart account whose spending rule is enforced on chain by channel-guard.",
      paid: { scheme: "exact", network: NETWORK, asset: USDC_SAC, amount: price, payTo: opts.payTo },
      note: "Stellar testnet only. Test money, test data.",
    });
  });
  return app;
}

if (isMain(import.meta.url)) {
  const { loadOrCreateKeys, fundWithFriendbot, ensureUsdcTrustline, keypair } = await import("./wallet.ts");
  const keys = loadOrCreateKeys(["merchant"]);
  await fundWithFriendbot(keys.merchant.publicKey);
  await ensureUsdcTrustline(keypair(keys.merchant));
  const choice = facilitatorChoice();
  const payTo = process.env.X402_PAY_TO || keys.merchant.publicKey;
  await listen(createSeller({ payTo, facilitatorUrl: facilitatorUrl(choice) }), SELLER_PORT);
  console.log(`seller on http://127.0.0.1:${SELLER_PORT}${PAID_ROUTE} (0.01 USDC to ${payTo}), ${facilitatorLabel(choice)}`);
}
