/**
 * "Try to break it": anyone can ask public Pepe (deployments/public-pepe.json, a second
 * smart account on channel-guard, whose agent key is public on purpose) to pay.
 * The request is signed with that key and simulated in enforcing mode, which runs the same
 * __check_auth -> channel-guard path the network runs on submit. Nothing is ever sent:
 * the server needs no secret of ours, and a request the leash allows costs nothing either.
 *
 * public-pepe.json names every contract it uses, so redeploying the main demo (which
 * rewrites deployments/testnet.json) never changes what this box asks.
 */
import { Address, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { CommitmentSigner, directTransfer, openChannel } from "../lib/channel.ts";
import type { Deployment } from "../lib/config.ts";
import { explain } from "../lib/explain.ts";
import { Soroban, SorobanError, type SmartAccountAuth } from "../lib/soroban.ts";

export interface PublicPepe {
  network: string;
  rpcUrl: string;
  networkPassphrase: string;
  usdc: string;
  channelWasmHash: string;
  factory: string;
  ed25519Verifier: string;
  channelGuard: string;
  /** Any account that exists: a simulation needs a transaction source, never its signature. */
  simulationSource: string;
  pepeAccount: string;
  agentRuleId: number;
  ownerRuleId?: number;
  agentPublicKey: string;
  agentSecretHex: string;
  /** The voucher key channel-guard pins for this account. Only its public half is needed to open. */
  commitmentPublicKey: string;
  ownerPublicKey?: string;
  providers: string[];
  dailyLimit: string;
  maxRefundWait: number;
  /** Who it may pay directly, outside any channel, and the most per payment (7 decimals). */
  merchants?: string[];
  maxPayment?: string;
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
  /** Refused because today's shared budget is spent: even the smallest channel or payment is refused. */
  budgetUsedUp?: boolean;
  request: TryRequest & { to: string };
  ms: number;
}

const MAX_USDC = 1_000_000; // public Pepe holds 1,000 testnet USDC: above that the token refuses first
const BUDGET_EXCEEDED = 4105;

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

/** Public Pepe's network and contracts, as a Deployment, from its own file only. */
export function publicDeployment(pub: PublicPepe): Deployment {
  return {
    network: pub.network,
    rpcUrl: pub.rpcUrl,
    networkPassphrase: pub.networkPassphrase,
    usdc: pub.usdc,
    channelWasmHash: pub.channelWasmHash,
    factory: pub.factory,
    ed25519Verifier: pub.ed25519Verifier,
    channelGuard: pub.channelGuard,
    pepeAccount: pub.pepeAccount,
    agentRuleId: pub.agentRuleId,
    ownerRuleId: pub.ownerRuleId ?? 0,
    provider: pub.providers[0] ?? "",
    ownerPublicKey: pub.ownerPublicKey ?? "",
    agentPublicKey: pub.agentPublicKey,
    commitmentPublicKey: pub.commitmentPublicKey,
    dailyLimit: pub.dailyLimit,
    maxRefundWait: pub.maxRefundWait,
  };
}

export interface PublicActors {
  pub: PublicPepe;
  dep: Deployment;
  sb: Soroban;
  agent: SmartAccountAuth;
}

export function publicActors(pub: PublicPepe): PublicActors {
  const dep = publicDeployment(pub);
  const sb = new Soroban(dep, Keypair.fromPublicKey(pub.simulationSource), true);
  const agent: SmartAccountAuth = {
    account: pub.pepeAccount,
    ruleId: pub.agentRuleId,
    signer: { secretHex: pub.agentSecretHex, publicHex: pub.agentPublicKey, verifier: pub.ed25519Verifier },
  };
  return { pub, dep, sb, agent };
}

/** Runs the request on testnet in simulation. Rejects when the leash refuses, and when testnet does not answer. */
export type Attempt = (a: PublicActors, req: TryRequest & { to: string }, amount: bigint) => Promise<unknown>;

export const simulate: Attempt = (a, req, amount) => {
  if (req.action === "open") {
    const commitment = req.key === "thief" ? CommitmentSigner.random() : { publicHex: a.pub.commitmentPublicKey };
    return openChannel(a.sb, a.agent, { provider: req.to, amount, refundWaitingPeriod: req.wait, commitment });
  }
  if (req.action === "transfer") return directTransfer(a.sb, a.agent, req.to, amount);
  return a.sb.invoke(
    a.dep.channelGuard,
    "set_providers",
    [xdr.ScVal.scvVec([new Address(req.to).toScVal()]), xdr.ScVal.scvU32(a.dep.agentRuleId), new Address(a.dep.pepeAccount).toScVal()],
    a.agent,
  );
};

/**
 * Whether an error is the leash answering: a contract, or the account's authorization
 * check, refused in simulation. Anything else (no answer from the RPC, a broken reply)
 * says nothing about the leash and must never be shown as "Blocked".
 */
export function isVerdict(e: unknown): e is SorobanError {
  return e instanceof SorobanError && (e.errors.length > 0 || /Error\((Auth|Contract),/.test(e.message));
}

const guardCode = (e: SorobanError, guard: string) => (e.contractId === guard ? e.contractCode : undefined);

/**
 * Asks public Pepe to do what the request says, in simulation only. Resolves with the
 * leash's verdict; rejects when testnet gives none.
 */
export function tryPay(pub: PublicPepe, req: TryRequest, attempt?: Attempt): Promise<TryResult>;
/** @deprecated public-pepe.json is self-contained: pass it alone. Its own values win over `base`. */
export function tryPay(base: Deployment, pub: PublicPepe, req: TryRequest): Promise<TryResult>;
export function tryPay(...args: [PublicPepe, TryRequest, Attempt?] | [Deployment, PublicPepe, TryRequest]): Promise<TryResult> {
  if (args.length === 3 && "pepeAccount" in args[1]) {
    const [base, pub, req] = args as [Deployment, PublicPepe, TryRequest];
    // An older public-pepe.json had no network fields and no simulation source of its own.
    return run({ ...base, ...pub, simulationSource: pub.simulationSource ?? base.provider }, req, simulate);
  }
  const [pub, req, attempt] = args as [PublicPepe, TryRequest, Attempt?];
  return run(pub, req, attempt ?? simulate);
}

async function run(pub: PublicPepe, req: TryRequest, attempt: Attempt): Promise<TryResult> {
  const t0 = Date.now();
  const a = publicActors(pub);
  // A stranger for a direct payment is a new contract address: it needs no USDC trustline,
  // so the payment reaches Pepe's authorization check instead of failing in the token first.
  const stranger = () => (req.action === "transfer" ? StrKey.encodeContract(Keypair.random().rawPublicKey()) : Keypair.random().publicKey());
  const request = { ...req, to: req.to === "random" ? stranger() : req.to };
  const amount = BigInt(Math.round(req.usdc * 1e7));
  const done = (r: { allowed: boolean; by: string; detail: string; budgetUsedUp?: boolean }): TryResult => ({ ...r, request, ms: Date.now() - t0 });
  try {
    await attempt(a, request, amount);
    return done({ allowed: true, by: "channel-guard approved it", detail: "Within the leash: the network would accept this. Simulated only, nothing was sent." });
  } catch (e) {
    if (!isVerdict(e)) throw e;
    const verdict = tokenError(explain(e, a.dep.channelGuard), e, a.dep.usdc);
    // Over budget for this amount, or nothing left at all today? The smallest channel tells.
    // A direct payment spends the same daily budget, so the same check applies to it.
    if (req.action !== "rewrite" && guardCode(e, a.dep.channelGuard) === BUDGET_EXCEEDED && (amount <= 1n || (await refusedForBudget(a, request, attempt)))) {
      const limit = Number(pub.dailyLimit) / 1e7;
      return done({
        allowed: false,
        budgetUsedUp: true,
        by: verdict.by,
        detail: `Even 0.0000001 USDC is refused: public Pepe's shared daily budget of ${limit} USDC is used up today. Anyone can spend it, because this agent key is public on purpose. It starts again at 00:00 UTC. That refusal is the leash working.`,
      });
    }
    return done({ allowed: false, ...verdict });
  }
}

/** The same request for 0.0000001 USDC: refused for the budget too means nothing is left today. */
async function refusedForBudget(a: PublicActors, request: TryRequest & { to: string }, attempt: Attempt): Promise<boolean> {
  try {
    await attempt(a, request, 1n);
    return false;
  } catch (e) {
    if (!isVerdict(e)) throw e;
    return guardCode(e, a.dep.channelGuard) === BUDGET_EXCEEDED;
  }
}

/** The USDC contract can refuse before Pepe's authorization is checked; say so in words. */
const TOKEN_CODES: Record<number, string> = { 10: "not enough USDC in the account", 13: "the receiver has no USDC trustline" };
function tokenError(r: { by: string; detail: string }, e: SorobanError, usdc: string) {
  const code = e.contractCode;
  if (e.contractId === usdc && code && TOKEN_CODES[code]) {
    return { by: `USDC contract #${code}: ${TOKEN_CODES[code]}`, detail: `${r.detail}. The token refused before channel-guard was asked.` };
  }
  return r;
}
