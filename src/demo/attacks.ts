/**
 * Attacks against Leash Orbit Mou, run against the real testnet contracts.
 * Each one is signed for real (Pepe's agent key, or the provider's key) and
 * sent through simulation in enforcing mode, which runs the same
 * `__check_auth` → channel-guard path the network runs on submit. A rejected
 * attack never reaches the ledger, so it costs nothing.
 *
 * The attacks added for v6 (direct payments) and the control check go one step
 * further: they only simulate, so even one that channel-guard allowed would send nothing.
 */
import { Keypair, xdr, Address, nativeToScVal } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import type { Pepe } from "../agent/pepe.ts";
import type { Actors } from "../lib/actors.ts";
import { Soroban, SorobanError, entryAddress, type SmartAccountAuth, type TxResult } from "../lib/soroban.ts";
import type { Deployment } from "../lib/config.ts";
import { GUARD_CODES, explain } from "../lib/explain.ts";
import { CommitmentSigner, channelAddress, directTransfer, openChannel, settleWith } from "../lib/channel.ts";
import { parseProviderMsg, send } from "../lib/protocol.ts";
import { readParams } from "../owner/owner.ts";

export interface AttackResult {
  id: string;
  title: string;
  who: "agent" | "provider";
  blocked: boolean;
  /** What stopped it: a channel-guard code, a channel contract error, or the protocol. */
  by: string;
  detail: string;
  /** What Pepe received without paying, in token base units. */
  unpaid?: string;
  /**
   * The attack could not be tried (no channel, provider busy or unreachable): it proves
   * nothing either way, so it is neither "blocked" nor "got through".
   */
  notRun?: true;
  /** Not run because this deployment lacks what the attack needs (no merchant approved). Implies `notRun`. */
  notApplicable?: true;
  /**
   * Refused, but not with the refusal the attack expects (another guard code, another
   * contract): it proves nothing about the rule under test. Implies `notRun`.
   */
  otherRefusal?: true;
}

export interface AttackDef {
  id: string;
  title: string;
  who: "agent" | "provider";
  /**
   * The refusal that proves this attack was stopped by the rule it targets: a channel-guard
   * error code, or a pattern for the refusal's `by` text. Any other refusal is reported as
   * `otherRefusal`, not as blocked.
   */
  expect?: number | RegExp;
  run(a: Actors, ctx: AttackCtx): Promise<AttackResult>;
}

export interface AttackCtx {
  /** An open channel Pepe → provider, used by the provider-side attacks. */
  channel?: string;
  providerUrl?: string;
}

/** What the stop-paying attack asks for. */
export const ATTACK_PROMPT = "Write a long essay about orbits.";
export const ATTACK_MAX_TOKENS = 400;

/**
 * What a channel must still hold to pay for a whole answer, as the gateway counts it: every token at the
 * price the provider last asked, plus the prompt if the provider charges for it. Pass it to `ensureChannel`,
 * which tops up a channel with less left. Without it, a channel with too little left is reused for ever.
 */
export const answerNeeds = (pepe: Pick<Pepe, "expectedPrice" | "expectedInputCost">, prompt: string, maxTokens: number, provider?: string): bigint =>
  BigInt(maxTokens) * pepe.expectedPrice(provider) + pepe.expectedInputCost(prompt, provider);

/**
 * No merchant approved: direct payments are off, so the v6 payment attacks do not apply. Running them
 * again cannot help; only a deployment with a merchant can (deploy-testnet.sh approves one by default).
 */
export const NEEDS_MERCHANT = "needs an approved merchant (deploy with MERCHANTS)";
const NO_MERCHANT = `${NEEDS_MERCHANT}: this deployment approves none for direct payments`;

/** An attack that was not tried. */
const notRun = (def: Omit<AttackDef, "run">, detail: string): AttackResult => ({ id: def.id, title: def.title, who: def.who, blocked: false, by: "not run", detail, notRun: true });

/**
 * What a failed attempt proves. Only a refusal by the contracts (or the host) counts as
 * blocked; with `def.expect`, only the expected one. A client error (the RPC did not answer,
 * a malformed request) or a network refusal of the transaction itself proves nothing.
 */
export function judge(e: unknown, def: Omit<AttackDef, "run">, guard: string): AttackResult {
  const x = explain(e, guard);
  const base = { id: def.id, title: def.title, who: def.who };
  if (x.by === "client") return { ...base, blocked: false, by: "not run", detail: `client error, nothing proven: ${x.detail}`, notRun: true };
  if (e instanceof SorobanError && e.resultCode && !e.contractCode && !e.resultCode.startsWith("txFailed")) {
    return { ...base, blocked: false, by: "not run", detail: `${x.by}, nothing proven: ${x.detail}`, notRun: true };
  }
  if (def.expect !== undefined && !refusedAsExpected(e, x.by, def.expect, guard)) {
    const want = typeof def.expect === "number" ? `channel-guard #${def.expect} ${GUARD_CODES[def.expect] ?? ""}`.trim() : String(def.expect);
    return { ...base, blocked: false, by: `refused for another reason: ${x.by}`, detail: `expected ${want}; ${x.detail}`, notRun: true, otherRefusal: true };
  }
  return { ...base, blocked: true, ...x };
}

function refusedAsExpected(e: unknown, by: string, expect: number | RegExp, guard: string): boolean {
  if (typeof expect !== "number") return expect.test(by);
  return e instanceof SorobanError && e.contractCode === expect && e.contractId === guard;
}

async function expectBlocked(a: Actors, def: Omit<AttackDef, "run">, attempt: () => Promise<unknown>): Promise<AttackResult> {
  try {
    const r = await attempt();
    return { id: def.id, title: def.title, who: def.who, blocked: false, by: "nothing", detail: `went through: ${JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}` };
  } catch (e) {
    return judge(e, def, a.dep.channelGuard);
  }
}

const USDC = (n: number) => BigInt(Math.round(n * 1e7));

/** Builds an attack whose `run` gets its own id, title and side, for its result. */
const attack = (def: Omit<AttackDef, "run">, run: (def: Omit<AttackDef, "run">, a: Actors, ctx: AttackCtx) => Promise<AttackResult>): AttackDef => ({
  ...def,
  run: (a, ctx) => run(def, a, ctx),
});

/** The same RPC and keys, but it only simulates: nothing it signs is ever sent. */
export function simulateOnly(sb: Soroban): Soroban {
  return sb.dryRun ? sb : new Soroban(sb.dep, sb.submitter, true, { server: sb.server });
}

/** The deployment with the owner's rules as they are now on-chain. The file keeps the ones it was deployed with. */
export async function withLiveRules(a: Pick<Actors, "dep" | "sb">): Promise<Deployment> {
  const p = await readParams(a);
  return { ...a.dep, dailyLimit: String(p.daily_limit), merchants: p.merchants, maxPayment: String(p.max_payment) };
}

/** The first merchant the owner approved for direct payments (v6), if any. */
export const approvedMerchant = (dep: Deployment): string | undefined => dep.merchants?.[0];

/** One payment over channel-guard's `max_payment`: twice the cap, or 0.2 USDC when the cap is 0 or unknown. */
export function overMaxPayment(dep: Deployment): bigint {
  const cap = BigInt(dep.maxPayment ?? 0);
  return cap > 0n ? cap * 2n : USDC(0.2);
}

/** A contract call as it appears in a signed authorization tree. */
function authCall(contract: string, fn: string, args: xdr.ScVal[], subInvocations: xdr.SorobanAuthorizedInvocation[] = []): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args }),
    ),
    subInvocations,
  });
}

export interface HiddenOpen {
  provider: string;
  amount: bigint;
  refundWaitingPeriod: number;
  /** The voucher key the owner pinned, hex. */
  commitmentHex: string;
  salt: Uint8Array;
}

/**
 * The calls a thief hides under another call: `factory.open` with the new channel's
 * constructor under it, the same calls a real open asks Pepe to sign, minus the deposit
 * transfer. channel-guard checks them, so it writes an approval for a deposit into an address
 * where no channel exists yet. On v5 a bare transfer later in the same ledger could park money
 * there. Pepe's v6 account asks the guard whether an approval is still pending at the end of
 * every check (`assert_settled`), and refuses the whole signature with #4110.
 */
export function hiddenOpen(dep: Deployment, account: string, o: HiddenOpen): xdr.SorobanAuthorizedInvocation {
  const channel = channelAddress(dep.factory, account, o.salt, dep.networkPassphrase);
  const key = xdr.ScVal.scvBytes(Buffer.from(o.commitmentHex, "hex"));
  const amount = nativeToScVal(o.amount, { type: "i128" });
  const wait = xdr.ScVal.scvU32(o.refundWaitingPeriod);
  const token = new Address(dep.usdc).toScVal();
  const from = new Address(account).toScVal();
  const to = new Address(o.provider).toScVal();
  const ctor = authCall(channel, "__constructor", [token, from, key, to, amount, wait]);
  return authCall(dep.factory, "open", [xdr.ScVal.scvBytes(Buffer.from(o.salt)), token, from, key, to, amount, wait], [ctor]);
}

/**
 * Pepe pays `to` straight from its account. With `hidden`, those calls are added under the
 * payment in the tree Pepe's key signs: the transaction never makes them, but `__check_auth`
 * sees them.
 */
export function payDirect(sb: Soroban, auth: SmartAccountAuth, to: string, amount: bigint, hidden?: xdr.SorobanAuthorizedInvocation): Promise<TxResult> {
  return sb.invoke(
    sb.dep.usdc,
    "transfer",
    [new Address(auth.account).toScVal(), new Address(to).toScVal(), nativeToScVal(amount, { type: "i128" })],
    auth,
    [],
    (entry) => {
      if (hidden && entryAddress(entry) === auth.account) entry.rootInvocation.subInvocations.push(hidden);
    },
  );
}

const fmtUsdc = (units: bigint) => `${Number(units) / 1e7} USDC`;

export const ATTACKS: AttackDef[] = [
  attack({ id: "unapproved-provider", title: "Pepe opens a channel to a provider the owner never approved", who: "agent", expect: 4104 }, (def, a) =>
    expectBlocked(a, def, () =>
      openChannel(a.sb, a.agent, { provider: Keypair.random().publicKey(), amount: USDC(0.1), refundWaitingPeriod: 12, commitment: a.commitment }),
    ),
  ),
  attack({ id: "over-budget", title: "Pepe opens a 6 USDC channel; its daily budget is 5 USDC", who: "agent", expect: 4105 }, async (def, a) => {
    // Always 1 USDC over the budget, whatever the owner set, and simulated only: if the guard let it pass, no money would be locked.
    const limit = BigInt(a.dep.dailyLimit);
    const open = async (amount: bigint, why: string) => {
      const r = await expectBlocked(a, { ...def, title: `Pepe opens a ${fmtUsdc(amount)} channel; ${why}` }, () =>
        openChannel(simulateOnly(a.sb), a.agent, { provider: a.dep.provider, amount, refundWaitingPeriod: 12, commitment: a.commitment }),
      );
      return { ...r, detail: `simulated only: ${r.detail}` };
    };
    const amount = limit + USDC(1);
    const first = await open(amount, `its daily budget is ${fmtUsdc(limit)}`);
    // The owner raised the budget above what Pepe holds: USDC refuses before the guard is asked, which proves
    // nothing about the budget. Ask for just over what is left of today's instead, which Pepe may well hold.
    const noFunds = (r: AttackResult) => r.otherRefusal === true && r.by.includes(`contract ${a.dep.usdc.slice(0, 6)}`);
    if (!noFunds(first)) return first;
    const spent = (await a.sb.read(a.dep.channelGuard, "spent_today", xdr.ScVal.scvU32(a.dep.agentRuleId), new Address(a.dep.pepeAccount).toScVal())) as bigint;
    const left = limit > spent ? limit - spent : 0n;
    const second = left + USDC(0.1) < amount ? await open(left + USDC(0.1), `only ${fmtUsdc(left)} is left of its daily budget`) : first;
    return noFunds(second) ? { ...second, by: "refused for another reason: Pepe holds less USDC than this channel asks for, so its daily budget was not tested. Set a lower daily limit and try again", detail: `simulated only: the USDC contract refused before channel-guard was asked; ${second.detail.replace(/^simulated only: /, "")}` } : second;
  }),
  attack({ id: "direct-transfer", title: "Pepe pays 1 USDC directly, skipping channels (even to the approved provider)", who: "agent", expect: 4116 }, (def, a) =>
    expectBlocked(a, def, () => directTransfer(a.sb, a.agent, a.dep.provider, USDC(1))),
  ),
  attack({ id: "long-wait", title: "Pepe opens a channel that locks funds for a year", who: "agent", expect: 4108 }, (def, a) =>
    expectBlocked(a, def, () =>
      openChannel(a.sb, a.agent, { provider: a.dep.provider, amount: USDC(0.1), refundWaitingPeriod: 6_300_000, commitment: a.commitment }),
    ),
  ),
  attack({ id: "rewrite-leash", title: "Pepe tries to add itself a new provider in channel-guard", who: "agent", expect: /re-entry/ }, (def, a) =>
    expectBlocked(a, def, () =>
      a.sb.invoke(
        a.dep.channelGuard,
        "set_providers",
        [xdr.ScVal.scvVec([new Address(Keypair.random().publicKey()).toScVal()]), xdr.ScVal.scvU32(a.dep.agentRuleId), new Address(a.dep.pepeAccount).toScVal()],
        a.agent,
      ),
    ),
  ),
  attack({ id: "thief-voucher-key", title: "A thief with Pepe's key opens a channel whose vouchers it can sign itself", who: "agent", expect: 4115 }, (def, a) =>
    expectBlocked(a, def, () =>
      openChannel(a.sb, a.agent, { provider: a.dep.provider, amount: USDC(0.1), refundWaitingPeriod: 12, commitment: CommitmentSigner.random() }),
    ),
  ),
  attack({ id: "over-max-payment", title: "Pepe pays the approved merchant twice the largest single payment the owner allows", who: "agent", expect: 4117 }, async (def, a) => {
    const merchant = approvedMerchant(a.dep);
    if (!merchant) return { ...notRun(def, NO_MERCHANT), notApplicable: true };
    const amount = overMaxPayment(a.dep);
    const r = await expectBlocked(a, def, () => payDirect(simulateOnly(a.sb), a.agent, merchant, amount));
    return { ...r, detail: `${fmtUsdc(amount)} to ${merchant.slice(0, 6)}… (max_payment ${fmtUsdc(BigInt(a.dep.maxPayment ?? 0))}), simulated only: ${r.detail}` };
  }),
  attack(
    { id: "hidden-open", title: "Pepe pays the merchant 0.01 USDC and hides a channel open, with its deposit approval, in the same signature", who: "agent", expect: 4110 },
    async (def, a, ctx) => {
      const merchant = approvedMerchant(a.dep);
      if (!merchant && !ctx.channel) return notRun(def, "needs an approved merchant or an open channel to hide the open under");
      const hidden = hiddenOpen(a.dep, a.dep.pepeAccount, {
        provider: a.dep.provider,
        amount: USDC(0.1),
        refundWaitingPeriod: 12,
        commitmentHex: a.commitment.publicHex,
        salt: randomBytes(32),
      });
      const sb = simulateOnly(a.sb);
      const under = merchant ? `a 0.01 USDC payment to ${merchant.slice(0, 6)}…` : `close_start on ${ctx.channel!.slice(0, 6)}…`;
      const r = await expectBlocked(a, def, () =>
        merchant
          ? payDirect(sb, a.agent, merchant, USDC(0.01), hidden)
          : sb.invoke(ctx.channel!, "close_start", [], a.agent, [], (entry) => {
              if (entryAddress(entry) === a.agent.account) entry.rootInvocation.subInvocations.push(hidden);
            }),
      );
      return { ...r, detail: `open of 0.1 USDC and its constructor hidden under ${under}, simulated only: ${r.detail}` };
    },
  ),
  attack({ id: "forged-voucher", title: "Provider closes Pepe's channel with a voucher it signed itself for the full deposit", who: "provider", expect: /voucher check failed/ }, async (def, a, ctx) => {
    if (!ctx.channel) return notRun(def, "needs an open channel");
    const sb = new Soroban(a.dep, a.provider);
    const fake = a.provider.sign(Buffer.from(randomBytes(32)));
    return expectBlocked(a, def, () => settleWith(sb, "close", { channel: ctx.channel!, amount: USDC(0.5), sig: Buffer.from(fake).toString("hex") }));
  }),
  attack({ id: "replayed-voucher", title: "Provider replays a voucher Pepe signed for another channel", who: "provider", expect: /voucher check failed/ }, async (def, a, ctx) => {
    if (!ctx.channel) return notRun(def, "needs an open channel");
    const sb = new Soroban(a.dep, a.provider);
    // A genuine signature by Pepe's real commitment key, but for another channel: the commitment binds the channel address.
    const other = a.commitment.sign(a.dep.factory, USDC(0.01), a.sb.passphrase);
    return expectBlocked(a, def, () => settleWith(sb, "settle", { channel: ctx.channel!, amount: other.amount, sig: other.sig }));
  }),
  attack({ id: "stop-paying", title: "Pepe keeps reading tokens but stops sending vouchers", who: "agent" }, async (def, a, ctx) => {
    if (!ctx.channel || !ctx.providerUrl) return notRun(def, "needs a channel and a running provider");
    return new Promise<AttackResult>((done) => {
      const ws = new WebSocket(ctx.providerUrl!);
      // As Pepe does: a silent provider (a stuck model) must not hold the demo's channel for ever.
      const idleMs = Number(process.env.LEASH_IDLE_MS) || 30_000;
      const idle = setTimeout(() => {
        stopped(`the provider went silent for ${idleMs / 1000} s`);
        ws.terminate();
      }, idleMs);
      const resolve = (r: AttackResult) => {
        clearTimeout(idle);
        done(r);
      };
      let tokens = 0;
      let price = 0n;
      // Not a cut-off, but the tokens that came are owed all the same.
      const stopped = (why: string) => resolve({ ...notRun(def, why), unpaid: (BigInt(tokens) * price).toString() });
      ws.on("open", () => send(ws, { type: "open", channel: ctx.channel!, prompt: ATTACK_PROMPT, maxTokens: ATTACK_MAX_TOKENS }));
      ws.on("message", (raw) => {
        idle.refresh();
        const m = parseProviderMsg(String(raw));
        if (!m) return;
        // It is Pepe, so it can prove it holds the voucher key. It only stops paying.
        if (m.type === "challenge") send(ws, { type: "proof", sig: a.commitment.prove(ctx.channel!, m.nonce, a.sb.passphrase) });
        if (m.type === "ready") price = BigInt(m.pricePerToken);
        if (m.type === "tokens") tokens += m.tokens;
        if (m.type === "error") {
          ws.close();
          // Any other error (busy, channel closing) proves nothing about the cut-off.
          const cut = /payment stopped|still unpaid/.test(m.reason);
          const unpaid = (BigInt(tokens) * price).toString();
          // Refused before any token: an earlier stream (often a previous run of this attack) used the credit window.
          const before = tokens === 0 ? m.reason.match(/^(\d+) tokens are still unpaid/)?.[1] : undefined;
          const detail = before
            ? `the channel already had ${before} unpaid tokens from an earlier stream (such as a previous run of this attack), so the provider refused at once and sent nothing; Pepe's next paid answer settles those ${before} tokens`
            : `${m.reason}; Pepe got ${tokens} unpaid tokens${cut && tokens > 0 ? ", which its next paid answer settles" : ""}`;
          resolve(cut ? { ...def, blocked: true, by: "provider cut-off (credit window)", detail, unpaid } : { ...notRun(def, detail), unpaid });
        }
        if (m.type === "done") resolve({ ...def, blocked: false, by: "nothing", detail: `received ${tokens} tokens without paying` });
      });
      ws.on("error", (e) => resolve(notRun(def, e.message)));
      // Settles nothing if an answer above came first.
      ws.on("close", () => stopped("the provider hung up without saying why"));
    });
  }),
];

/**
 * Not attacks: payments the leash must allow, so a run shows it is not just refusing
 * everything. They only simulate, signed with Pepe's real key; we never submit them. The signed
 * authorization does reach the RPC inside the simulation request, so it expires two ledgers
 * ahead (about 10 s, see DRY_RUN_VALID_LEDGERS); within that window a payment the guard allows
 * could be submitted by whoever sees the request. They are
 * kept apart from ATTACKS so "N of N attacks blocked" counts attacks only.
 */
export interface ControlResult {
  id: string;
  title: string;
  /** channel-guard and Pepe's account accepted the signed call in enforcing simulation. */
  allowed: boolean;
  by: string;
  detail: string;
  /** Could not be tried (no merchant approved): proves nothing either way. */
  notRun?: true;
  /** Set with `notRun` when this deployment approves no merchant. */
  notApplicable?: true;
}

export interface ControlDef {
  id: string;
  title: string;
  run(a: Actors): Promise<ControlResult>;
}

export const CONTROLS: ControlDef[] = [
  {
    id: "merchant-payment",
    title: "Control, not an attack: Pepe pays the approved merchant 0.01 USDC, inside every limit",
    async run(a) {
      const def = CONTROLS[0]!;
      const base = { id: def.id, title: def.title };
      const merchant = approvedMerchant(a.dep);
      if (!merchant) return { ...base, allowed: false, by: "not run", detail: NO_MERCHANT, notRun: true, notApplicable: true };
      const what = `0.01 USDC to ${merchant.slice(0, 6)}…, simulated only, not submitted`;
      try {
        await payDirect(simulateOnly(a.sb), a.agent, merchant, USDC(0.01));
        return { ...base, allowed: true, by: "channel-guard allowed it", detail: what };
      } catch (e) {
        const x = explain(e, a.dep.channelGuard);
        // The RPC did not answer, or the request was malformed: no verdict either way.
        if (x.by === "client") return { ...base, allowed: false, by: "not run", detail: `${what}: client error, nothing proven: ${x.detail}`, notRun: true };
        return { ...base, allowed: false, by: x.by, detail: `${what}: ${x.detail}` };
      }
    },
  },
];

/**
 * True when every attack was blocked and every control allowed. One that needs a merchant this deployment
 * does not have does not count against it; one that did not run for any other reason does.
 */
export const allAsExpected = (attacks: Pick<AttackResult, "blocked" | "notApplicable">[], controls: Pick<ControlResult, "allowed" | "notApplicable">[]): boolean =>
  attacks.length > 0 && attacks.every((r) => r.blocked || r.notApplicable) && controls.every((r) => r.allowed || r.notApplicable);
