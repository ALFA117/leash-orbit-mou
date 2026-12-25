/**
 * "Try to break it": anyone can ask public Pepe (deployments/public-pepe.json, a second
 * smart account on channel-guard, whose agent key is public on purpose) to pay.
 * The request is signed with that key and simulated in enforcing mode, which runs the same
 * __check_auth -> channel-guard path the network runs on submit.
 *
 * One case can also be sent for real (tryReal): a direct payment of 0.01 USDC or less to the
 * approved merchant, only when the visitor asks for it, and only while public Pepe has spent
 * less than half its daily budget today. The XLM fee is paid by the agent key's own classic
 * account, whose secret is the same published key, so the server still holds no secret of ours.
 *
 * public-pepe.json names every contract it uses, so redeploying the main demo (which
 * rewrites deployments/testnet.json) never changes what this box asks.
 */
import { Address, Keypair, StrKey, type rpc, xdr } from "@stellar/stellar-sdk";
import { CommitmentSigner, directTransfer, openChannel } from "../lib/channel.ts";
import type { Deployment } from "../lib/config.ts";
import { explain } from "../lib/explain.ts";
import { CONFIRM_MARGIN_MS, Soroban, SorobanError, type SmartAccountAuth } from "../lib/soroban.ts";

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
  /** Allowed in simulation, and a case the box may send for real if the visitor asks (see tryReal). */
  realOk?: boolean;
  /** Only when the visitor asked for a real send: what happened to it. */
  real?: RealSend;
  request: TryRequest & { to: string };
  ms: number;
}

export interface RealSend {
  /** True only when the payment is in a ledger. */
  sent: boolean;
  hash?: string;
  link?: string;
  ledger?: number;
  /** Handed to the network, but no ledger took it before its time limit: it never happened, so it may be tried again. */
  expired?: boolean;
  note: string;
}

/** The largest payment the box sends for real: 0.01 USDC (7 decimals). */
export const REAL_MAX = 100_000n;
/**
 * Real sends stop once public Pepe's spend today would pass this: 0.25 USDC, half its 0.5 USDC daily budget.
 * It holds within one server instance. Vercel may run several at once, so across them it is about 0.25:
 * channel-guard's 0.5 USDC budget, checked on-chain, is the hard limit.
 */
export const REAL_DAY_CAP = 2_500_000n;

/**
 * A real send fits inside the Vercel function's maxDuration, 60 s (scripts/site-config.mjs; a test keeps the two in step):
 *   20 s  to wait its turn, check the cap and hand the transaction to the network, else nothing is sent
 *   20 s  the transaction's own time bound (counted from when it is built, so it ends sooner)
 *   10 s  CONFIRM_MARGIN_MS, for an RPC that reports the last ledgers late
 *   then the answer, at 55 s at the latest, whatever the RPC does.
 */
export const REAL_SUBMIT_WITHIN_MS = 20_000;
export const REAL_TX_TIMEOUT_S = 20;
export const REAL_ANSWER_WITHIN_MS = REAL_SUBMIT_WITHIN_MS + REAL_TX_TIMEOUT_S * 1000 + CONFIRM_MARGIN_MS + 5_000;

/**
 * Longest the box waits for one RPC answer. A request that hangs would otherwise hold the fee account's
 * queue, and every later real send of this instance behind it.
 */
export const RPC_TIMEOUT_MS = 8_000;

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

export function publicActors(pub: PublicPepe, server?: rpc.Server): PublicActors {
  const dep = publicDeployment(pub);
  const sb = new Soroban(dep, Keypair.fromPublicKey(pub.simulationSource), true, { server, rpcTimeoutMs: RPC_TIMEOUT_MS });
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

/** `probe` checks a budget refusal at 0.0000001 USDC: always a simulation, so a real send never sends a probe. */
async function run(pub: PublicPepe, req: TryRequest, attempt: Attempt, probe: Attempt = attempt, server?: rpc.Server): Promise<TryResult> {
  const t0 = Date.now();
  const a = publicActors(pub, server);
  // A stranger for a direct payment is a new contract address: it needs no USDC trustline,
  // so the payment reaches Pepe's authorization check instead of failing in the token first.
  const stranger = () => (req.action === "transfer" ? StrKey.encodeContract(Keypair.random().rawPublicKey()) : Keypair.random().publicKey());
  const request = { ...req, to: req.to === "random" ? stranger() : req.to };
  const amount = BigInt(Math.round(req.usdc * 1e7));
  const done = (r: { allowed: boolean; by: string; detail: string; budgetUsedUp?: boolean }): TryResult => ({ ...r, request, ms: Date.now() - t0 });
  try {
    await attempt(a, request, amount);
    const allowed = done({ allowed: true, by: "channel-guard approved it", detail: "Within the leash: the network would accept this. Simulated only, nothing was sent." });
    return realRefusal(pub, request, amount) === null ? { ...allowed, realOk: true } : allowed;
  } catch (e) {
    if (!isVerdict(e)) throw e;
    const verdict = tokenError(explain(e, a.dep.channelGuard), e, a.dep.usdc);
    // Over budget for this amount, or nothing left at all today? The smallest channel tells.
    // A direct payment spends the same daily budget, so the same check applies to it.
    if (req.action !== "rewrite" && guardCode(e, a.dep.channelGuard) === BUDGET_EXCEEDED && (amount <= 1n || (await refusedForBudget(a, request, probe)))) {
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

/** Why the box will not send this request for real, or null when it may. */
export function realRefusal(pub: PublicPepe, req: TryRequest, amount: bigint): string | null {
  if (req.action !== "transfer" || !(pub.merchants ?? []).includes(req.to)) return "Only a direct payment to the approved merchant is ever sent for real.";
  if (amount < 1n || amount > REAL_MAX) return `Only payments of ${Number(REAL_MAX) / 1e7} USDC or less are sent for real.`;
  return null;
}

/**
 * Who pays the XLM fee of a real send: the agent key used as a classic Stellar account (G…).
 * Its secret is agentSecretHex, already public, so anyone can use, empty or change it. If it can
 * no longer pay (see feeAccountProblem), real sends stop and the box simulates instead.
 */
export function feePayer(pub: PublicPepe): Keypair {
  return Keypair.fromRawEd25519Seed(Buffer.from(pub.agentSecretHex, "hex"));
}

/** The fee account must keep at least this much XLM above its reserve: 5 XLM (7 decimals). One real send costs well under 1 XLM. */
export const FEE_MIN = 50_000_000n;
const BASE_RESERVE = 5_000_000n; // 0.5 XLM per reserve entry on testnet
const SEQ_MAX = 2n ** 63n - 1n;

/** The parts of a classic account entry this file reads. stellar-sdk 17 decodes XDR into plain objects. */
interface AccountView {
  balance?: bigint | number | string;
  seqNum?: bigint | number | string;
  numSubEntries?: number;
  thresholds?: Uint8Array | { value?: Uint8Array };
  ext?: { type?: string; v1?: { liabilities?: { selling?: bigint | number }; ext?: { type?: string; v2?: { numSponsored?: number; numSponsoring?: number } } } };
}

/**
 * Why the fee account cannot pay for a real send, or null when it can. Anyone holding the public key
 * can empty it, raise its thresholds, drop its master key or use up its sequence numbers, so each is checked.
 */
export function feeAccountProblem(pk: string, entry: { val?: unknown } | undefined): string | null {
  const val = entry?.val as { type?: string; value?: AccountView } | undefined;
  if (val?.type !== "account" || !val.value) return `the fee account ${pk} has no testnet XLM`;
  const acc = val.value;
  const v2 = acc.ext?.type === "v1" && acc.ext.v1?.ext?.type === "v2" ? acc.ext.v1.ext.v2 : undefined;
  const entries = 2n + BigInt(acc.numSubEntries ?? 0) + BigInt(v2?.numSponsoring ?? 0) - BigInt(v2?.numSponsored ?? 0);
  const selling = BigInt(acc.ext?.type === "v1" ? (acc.ext.v1?.liabilities?.selling ?? 0) : 0);
  const spendable = BigInt(acc.balance ?? 0) - entries * BASE_RESERVE - selling;
  if (spendable < FEE_MIN) return `the fee account ${pk} has less than ${Number(FEE_MIN) / 1e7} testnet XLM it can spend`;
  const th = acc.thresholds instanceof Uint8Array ? acc.thresholds : acc.thresholds?.value;
  const [master = 1, , medium = 0] = th ?? [];
  if (master < Math.max(1, medium)) return `the fee account ${pk} no longer accepts the public key's signature`;
  if (BigInt(acc.seqNum ?? 0) >= SEQ_MAX - 1000n) return `the fee account ${pk} has run out of sequence numbers`;
  return null;
}

/** A real send that was handed to the network and got no clear answer. The visitor can look it up by its hash. */
export class UnclearSend extends Error {
  constructor(
    message: string,
    readonly hash: string,
    readonly link: string,
  ) {
    super(message);
  }
}

/** Stops a real send before it is handed to the network. The box simulates instead and says why. */
class NotNow extends Error {}

export interface RealOptions {
  /** RPC client to use instead of one for pub.rpcUrl. Tests pass a fake. */
  server?: rpc.Server;
  /** Wait between two polls of a sent transaction, in ms. */
  pollMs?: number;
  /** Runs the request when it is not sent for real. Tests pass their own. */
  simulate?: Attempt;
  /** Default: REAL_SUBMIT_WITHIN_MS and REAL_ANSWER_WITHIN_MS. Tests pass shorter ones. */
  submitWithinMs?: number;
  answerWithinMs?: number;
}

/** One real send: when it started, its hash once it is handed to the network, and whether its answer already went out. */
interface RealRun {
  startedAt: number;
  hash?: string;
  over: boolean;
}

const txLink = (pub: PublicPepe, hash: string) => `https://stellar.expert/explorer/${pub.network === "public" ? "public" : "testnet"}/tx/${hash}`;

/**
 * Like tryPay, but sends the payment for real when every cap allows it: (1) only an approved-merchant
 * payment of REAL_MAX or less, (2) only while spent_today + amount stays at or under REAL_DAY_CAP, read
 * from channel-guard again when the send's turn comes, after every earlier send of this instance has
 * finished, (3) only when the fee account can pay. Otherwise it simulates and says why in `real.note`.
 *
 * Always answers within REAL_ANSWER_WITHIN_MS. Rejects with UnclearSend, which carries the hash, when the
 * transaction may or may not have happened. Any other rejection means nothing was sent, now or later.
 */
export async function tryReal(pub: PublicPepe, req: TryRequest, opts: RealOptions = {}): Promise<TryResult> {
  const live: RealRun = { startedAt: Date.now(), over: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Nothing is handed over after this: a paused server instance must not wake up later and send.
      live.over = true;
      const why = "testnet took too long";
      reject(live.hash ? new UnclearSend(why, live.hash, txLink(pub, live.hash)) : new Error(why));
    }, opts.answerWithinMs ?? REAL_ANSWER_WITHIN_MS);
  });
  try {
    return await Promise.race([realSend(pub, req, opts, live), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function realSend(pub: PublicPepe, req: TryRequest, opts: RealOptions, live: RealRun): Promise<TryResult> {
  const sim = opts.simulate ?? simulate;
  const amount = BigInt(Math.round(req.usdc * 1e7));
  const instead = async (note: string): Promise<TryResult> => {
    const r = await run(pub, req, sim, sim, opts.server);
    return { ...r, realOk: undefined, real: { sent: false, note: `${note} Simulated instead.` } };
  };
  const no = realRefusal(pub, req, amount);
  if (no) return instead(no);

  const a = publicActors(pub, opts.server);
  const fee = feePayer(pub);
  const feeKey = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: fee.xdrAccountId() }));
  const problem = feeAccountProblem(fee.publicKey(), (await a.sb.server.getLedgerEntries(feeKey)).entries[0]);
  if (problem) return instead(`Real sends are off: ${problem}.`);
  /** Why the day's cap stops this payment right now, or null. */
  const paused = async (): Promise<string | null> => {
    const spent = BigInt((await a.sb.read(a.dep.channelGuard, "spent_today", xdr.ScVal.scvU32(a.dep.agentRuleId), new Address(a.dep.pepeAccount).toScVal())) as bigint | number);
    if (spent + amount <= REAL_DAY_CAP) return null;
    return `Real sends paused until 00:00 UTC to keep the box working: public Pepe has spent ${Number(spent) / 1e7} USDC today, and real sends stop at about ${Number(REAL_DAY_CAP) / 1e7} USDC.`;
  };
  // Asked before queueing, so a paused box answers at once.
  const early = await paused();
  if (early) return instead(early);

  const t0 = Date.now();
  const inTime = () => {
    if (live.over || Date.now() - live.startedAt > (opts.submitWithinMs ?? REAL_SUBMIT_WITHIN_MS)) {
      throw new NotNow("Not sent: testnet is slow right now, or other visitors' real sends were ahead of this one. Try again in a minute.");
    }
  };
  const sender = new Soroban(a.dep, fee, false, {
    server: opts.server,
    pollMs: opts.pollMs,
    rpcTimeoutMs: RPC_TIMEOUT_MS,
    txTimeoutS: REAL_TX_TIMEOUT_S,
    // Every earlier send of this instance has finished by now, so this read counts them. An RPC node that is a
    // ledger behind could still miss the last one (0.01 USDC): the cap is about 0.25, the on-chain budget is exact.
    onTurn: async () => {
      inTime();
      const note = await paused();
      if (note) throw new NotNow(note);
    },
    onSubmit: (hash) => {
      inTime();
      live.hash = hash;
    },
  });
  let tx: { hash: string; ledger: number } | undefined;
  /** What went wrong after the send's own simulation passed. */
  let after: SorobanError | undefined;
  const send: Attempt = async (actors, request, amt) => {
    try {
      tx = await directTransfer(sender, actors.agent, request.to, amt);
    } catch (e) {
      if (e instanceof SorobanError) after = e;
      throw e;
    }
  };
  let r: TryResult;
  try {
    r = await run(pub, req, send, sim, opts.server);
  } catch (e) {
    if (e instanceof NotNow) return instead(e.message);
    // No verdict from a contract. Say what is known, never more.
    const request = { ...req, to: req.to };
    const ms = Date.now() - t0;
    if (after?.txHash && after.resultCode) {
      // In a ledger and failed there, for a reason that is not a contract error (a resource limit, say).
      const note = `Sent, but it failed in its ledger (${after.resultCode}), so no USDC moved.`;
      return { allowed: false, by: `testnet: ${after.resultCode}`, detail: `channel-guard approved it in simulation. ${note}`, request, ms, real: { sent: false, hash: after.txHash, link: txLink(pub, after.txHash), note } };
    }
    if (after?.notSent) {
      // Refused before the network took it: the fee account was changed, say, or another send used its sequence number first.
      const note = `Testnet refused the transaction itself (${after.resultCode}), so nothing was sent and no USDC moved.`;
      return {
        allowed: true,
        by: "channel-guard approved it, but testnet refused the transaction",
        detail: `Within the leash. ${note} The fee account is public, so anyone can change it.`,
        request,
        ms,
        real: { sent: false, note },
      };
    }
    if (after?.txHash && after.expired) {
      const note = "No ledger took this transaction before its time limit, so no USDC moved, and none will. You can try again.";
      return {
        allowed: true,
        by: "channel-guard approved it, but testnet did not include it in time",
        detail: "Within the leash, but testnet was too slow this time.",
        realOk: true,
        request,
        ms,
        real: { sent: false, expired: true, hash: after.txHash, link: txLink(pub, after.txHash), note },
      };
    }
    // Never handed to the network: nothing was sent. Handed over with no clear answer: the hash is known.
    if (!live.hash) throw e;
    const why = String((e as { message?: unknown } | undefined)?.message ?? e).split("\n")[0] ?? "";
    throw new UnclearSend(why, live.hash, txLink(pub, live.hash));
  }
  if (!r.allowed || !tx) {
    const failed = after?.txHash;
    // A transaction that reached a ledger and failed there has a hash: show it, it is on the record.
    if (failed) {
      const note = "Sent, but it failed in its ledger, so no USDC moved.";
      return { ...r, realOk: undefined, detail: `${r.detail.replace(/\.$/, "")}. ${note}`, real: { sent: false, hash: failed, link: txLink(pub, failed), note } };
    }
    return { ...r, realOk: undefined, real: { sent: false, note: "Refused before sending, so nothing was sent." } };
  }
  return {
    ...r,
    realOk: undefined,
    by: "channel-guard approved it, and testnet took it",
    detail: "This one really happened: sent on testnet from a key that is public on purpose. Real sends are capped at 0.01 USDC each. The box stops at about 0.25 USDC a day; the on-chain 0.5 USDC budget is the hard limit.",
    real: { sent: true, hash: tx.hash, link: txLink(pub, tx.hash), ledger: tx.ledger, note: "Sent on testnet." },
  };
}
