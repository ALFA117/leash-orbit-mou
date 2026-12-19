/**
 * "Try to break it": anyone can ask public Pepe (deployments/public-pepe.json, a second
 * smart account on the same channel-guard, whose agent key is public on purpose) to pay.
 * The request is signed with that key and simulated in enforcing mode, which runs the same
 * __check_auth -> channel-guard path the network runs on submit. Nothing is ever sent:
 * the server needs no secret of ours, and a request the leash allows costs nothing either.
 */
import { Address, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { CommitmentSigner, directTransfer, openChannel } from "../lib/channel.ts";

import type { Deployment } from "../lib/config.ts";
import { explain } from "../lib/explain.ts";
import { Soroban, type SmartAccountAuth } from "../lib/soroban.ts";

export interface PublicPepe {
  pepeAccount: string;
  agentRuleId: number;
  agentPublicKey: string;
  agentSecretHex: string;
  /** The voucher key channel-guard pins for this account. Only its public half is needed to open. */
  commitmentPublicKey: string;
  providers: string[];
  dailyLimit: string;
  maxRefundWait: number;
}

export type Action = "open" | "transfer" | "rewrite";

export interface TryRequest {
  action: Action;
  /** A G… address, or "random" for a provider nobody approved. */
  to: string;
  usdc: number;
  /** Ledgers the money stays locked before Pepe can take it back (only for "open"). */
  wait: number;
  /** Whose voucher key the channel uses (only for "open"): the one the owner pinned, or one the thief made. */
  key: "pinned" | "thief";
}

export interface TryResult {
  allowed: boolean;
  /** What decided: a channel-guard code, another contract, or the Soroban host. */
  by: string;
  detail: string;
  request: TryRequest & { to: string };
  ms: number;
}

const MAX_USDC = 1_000_000; // public Pepe holds 1,000 testnet USDC: above that the token refuses first

/** Throws a message meant for the person who sent it. */
export function parseTry(q: Record<string, unknown>): TryRequest {
  const action = String(q.action ?? "");
  if (action !== "open" && action !== "transfer" && action !== "rewrite") throw new Error("action must be open, transfer or rewrite");
  const to = String(q.to ?? "random").trim();
  if (to !== "random" && !StrKey.isValidEd25519PublicKey(to)) throw new Error("to must be a Stellar address (G…) or random");
  const usdc = Number(q.usdc ?? 0.1);
  if (!Number.isFinite(usdc) || usdc <= 0 || usdc > MAX_USDC) throw new Error(`usdc must be more than 0 and at most ${MAX_USDC}`);
  const wait = Math.round(Number(q.wait ?? 12));
  if (!Number.isFinite(wait) || wait < 1 || wait > 10_000_000) throw new Error("wait must be between 1 and 10,000,000 ledgers");
  const key = String(q.key ?? "pinned");
  if (key !== "pinned" && key !== "thief") throw new Error("key must be pinned or thief");
  return { action, to, usdc, wait, key };
}

export function publicActors(base: Deployment, pub: PublicPepe) {
  const dep: Deployment = { ...base, pepeAccount: pub.pepeAccount, agentPublicKey: pub.agentPublicKey, agentRuleId: pub.agentRuleId };
  // Simulation needs an existing account as the transaction source, not its signature.
  const sb = new Soroban(dep, Keypair.fromPublicKey(base.provider), true);
  const agent: SmartAccountAuth = {
    account: pub.pepeAccount,
    ruleId: pub.agentRuleId,
    signer: { secretHex: pub.agentSecretHex, publicHex: pub.agentPublicKey, verifier: base.ed25519Verifier },
  };
  return { dep, sb, agent };
}

export async function tryPay(base: Deployment, pub: PublicPepe, req: TryRequest): Promise<TryResult> {
  const t0 = Date.now();
  const { dep, sb, agent } = publicActors(base, pub);
  // A stranger for a direct payment is a new contract address: it needs no USDC trustline,
  // so the payment reaches Pepe's authorization check instead of failing in the token first.
  const stranger = () => (req.action === "transfer" ? StrKey.encodeContract(Keypair.random().rawPublicKey()) : Keypair.random().publicKey());
  const to = req.to === "random" ? stranger() : req.to;
  const amount = BigInt(Math.round(req.usdc * 1e7));
  const request = { ...req, to };
  try {
    if (req.action === "open") {
      const commitment = req.key === "thief" ? CommitmentSigner.random() : { publicHex: pub.commitmentPublicKey };
      await openChannel(sb, agent, { provider: to, amount, refundWaitingPeriod: req.wait, commitment });
    } else if (req.action === "transfer") {
      await directTransfer(sb, agent, to, amount);
    } else {
      await sb.invoke(
        dep.channelGuard,
        "set_providers",
        [xdr.ScVal.scvVec([new Address(to).toScVal()]), xdr.ScVal.scvU32(dep.agentRuleId), new Address(dep.pepeAccount).toScVal()],
        agent,
      );
    }
    return { allowed: true, by: "channel-guard approved it", detail: "Within the leash: the network would accept this. Simulated only, nothing was sent.", request, ms: Date.now() - t0 };
  } catch (e) {
    return { allowed: false, ...tokenError(explain(e, dep.channelGuard), e, dep.usdc), request, ms: Date.now() - t0 };
  }
}

/** The USDC contract can refuse before Pepe's authorization is checked; say so in words. */
const TOKEN_CODES: Record<number, string> = { 10: "not enough USDC in the account", 13: "the receiver has no USDC trustline" };
function tokenError(r: { by: string; detail: string }, e: unknown, usdc: string) {
  const code = (e as { contractCode?: number; contractId?: string }).contractCode;
  if ((e as { contractId?: string }).contractId === usdc && code && TOKEN_CODES[code]) {
    return { by: `USDC contract #${code}: ${TOKEN_CODES[code]}`, detail: `${r.detail}. The token refused before channel-guard was asked.` };
  }
  return r;
}
