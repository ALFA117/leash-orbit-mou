/**
 * Pepe, the paying agent. It opens a channel from its smart account (on
 * channel-guard's leash), then pays per token: after each batch of tokens it
 * signs a cumulative voucher for exactly what it received. It refuses to sign
 * for tokens it never got or above its per-request cap.
 */
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { Address, xdr } from "@stellar/stellar-sdk";
import { dataDir } from "../lib/config.ts";
import type { AgentActors } from "../lib/actors.ts";
import type { Announcement } from "../lib/announce.ts";
import { channelAddress, closeStart, openChannel, readChannel, refund, topUp, type ChannelState } from "../lib/channel.ts";
import { SorobanError } from "../lib/soroban.ts";
import { CHARS_PER_TOKEN, estimateTokens } from "../lib/llm.ts";
import { inputTokens } from "../lib/price.ts";
import { parseProviderMsg, send, type Finish, type Prompt, type ProviderMsg, LIST_PRICE } from "../lib/protocol.ts";
import { ChannelBook, type SavedChannel } from "./book.ts";

export type { SavedChannel, ChannelStatus } from "./book.ts";

export interface AskEvents {
  /** Aborting ends the stream. Tokens already on their way are still signed for, so the channel stays usable. */
  signal?: AbortSignal;
  onText?(text: string): void;
  onVoucher?(amount: bigint, tokens: number, signMs: number): void;
  /** How long the provider may send nothing useful before Pepe gives up. Defaults to LEASH_IDLE_MS, else 30 s. */
  idleMs?: number;
  /** The longest one answer may take. Default: 10 minutes, or 1 s per token asked if that is longer. */
  totalMs?: number;
}

export interface AskResult {
  text: string;
  tokens: number;
  vouchers: number;
  paid: bigint;
  /** What this answer's vouchers paid on top of `paid`: tokens an earlier stream left unpaid. Missing when there were none. */
  settled?: bigint;
  /** The prompt's tokens, when the provider charged for them and a voucher paid it (part of `paid`). Missing when the prompt was free. */
  inputTokens?: number;
  model: string;
  reportedOutputTokens?: number;
  finish: Finish;
}

/** A cancelled answer still paid for the tokens that arrived; `paid` says how much. */
export class CancelledError extends Error {
  constructor(readonly partial: AskResult = { text: "", tokens: 0, vouchers: 0, paid: 0n, model: "", finish: "stop" }) {
    super("the request was cancelled");
    this.name = "CancelledError";
  }
}

/** The answer failed after Pepe had paid for part of it; `partial` says how much. */
export class PartlyPaidError extends Error {
  constructor(
    cause: Error,
    readonly partial: AskResult,
  ) {
    super(cause.message, { cause });
    this.name = "PartlyPaidError";
  }
}

export interface ReclaimResult {
  channel: string;
  closeTx?: string;
  /** Missing when the provider closed the channel first, which already sent Pepe the rest. */
  refundTx?: string;
  /** What came back to Pepe's account. */
  refunded: bigint;
  /** What the provider cashed during the waiting period (0 if it never showed up). */
  providerTook: bigint;
  /** One entry per channel reclaimed, when there were several (the first one is the one above). */
  channels?: ReclaimResult[];
}

/** What reclaim says when the provider closed the channel first and the rest is already back. */
export const ALREADY_EMPTY = "this channel is already empty";

/** How long an open can still land after it was sent: the transaction is valid 120 s, Pepe waits 130 s. */
export const PENDING_MS = 180_000;
/** How long after its open Pepe looks again, before each request, for a channel the RPC did not know. `reclaim` always looks. */
const LOOK_AGAIN_MS = 60 * 60_000;
/** A record written this far ahead of the chain's clock says nothing about when it was written. */
const CLOCK_ERROR_MS = 10 * 60_000;
/**
 * What Pepe pays, in all, per channel, for text it has no record of: the provider's credit window. After a
 * crash Pepe cannot know what it received last, so it takes the provider's word for this much and no more.
 */
const MAX_CARRIED_TOKENS = 32n;
/** A claim above that makes Pepe change channel, but only once per provider in this time: each new channel locks a deposit of the daily budget. */
const LEAVE_AGAIN_MS = 24 * 60 * 60_000;
/** The wait Pepe asks for when it opens a channel (ledgers). */
const REFUND_WAIT = 12;

/**
 * The largest message Pepe takes from a provider. One "tokens" message may carry a whole answer, so this
 * is twice the maximum answer (like the per-request cap) with every character escaped as \uXXXX (6 bytes),
 * plus 64 KiB for the other fields. Never above the 100 MiB that `ws` allows by default.
 */
export function maxProviderMessageBytes(maxTokens: number): number {
  return Math.min(64 * 1024 + 2 * maxTokens * CHARS_PER_TOKEN * 6, 100 * 1024 * 1024);
}

/** The RPC answered that it knows no such contract. */
export const notFound = (e: unknown) => (e as { code?: number }).code === 404;
/** channel-guard's #4109 UnknownChannel: the refusal is about this channel, not about Pepe's budget or a freeze. */
const unknownToGuard = (e: unknown, guard: string) => e instanceof SorobanError && e.contractId === guard && e.contractCode === 4109;
/**
 * Nothing is left in the channel, by two answers of the RPC that agree: its balance, and its record of a close
 * (or of everything paid out). One wrong "balance 0" alone must not make Pepe forget a deposit.
 */
export const emptied = (st: ChannelState) => st.balance === 0n && (st.closeEffectiveAt !== undefined || (st.deposited > 0n && st.withdrawn >= st.deposited));
const usdc = (n: bigint) => Number(n) / 1e7;

export class Pepe {
  readonly book = new ChannelBook(join(dataDir(), "pepe-channels.json"));
  /** One ensureChannel at a time per provider, so concurrent calls never open two channels. */
  private readonly locks = new Map<string, Promise<unknown>>();

  /** The last price each provider asked in "ready" and Pepe accepted (USDC base units per token). Kept in memory only. */
  private readonly quoted = new Map<string, bigint>();
  /** The same for input tokens: 0 when the provider's "ready" asked nothing for the prompt. */
  private readonly quotedInput = new Map<string, bigint>();

  /**
   * The most Pepe pays per token (USDC base units). A provider asking more is refused before Pepe
   * pays for a single token. Default: LIST_PRICE (0.0001 USDC). The CLIs pass MAX_PRICE_PER_TOKEN.
   *
   * `maxInputPricePerToken` is the same for input tokens. Default 0: a provider that charges
   * for the prompt at all is refused. The CLIs pass MAX_INPUT_PRICE_PER_TOKEN.
   */
  constructor(
    readonly a: AgentActors,
    readonly maxPricePerToken = LIST_PRICE,
    readonly maxInputPricePerToken = 0n,
  ) {}

  /**
   * The price to size a top-up with: the last price this provider asked, or Pepe's cap before
   * the first answer. Sizing by the cap alone would lock more money than needed when the cap is
   * well above the real price.
   */
  expectedPrice(provider = this.a.dep.provider): bigint {
    return this.quoted.get(provider) ?? this.maxPricePerToken;
  }

  /** True once this provider has said a price Pepe accepted (since this process started). */
  knowsPrice(provider = this.a.dep.provider): boolean {
    return this.quoted.has(provider);
  }

  /**
   * What this prompt should cost at the input price the provider last asked, or at Pepe's cap
   * before the first answer. Added to a top-up, so a charged prompt does not leave too little
   * for the answer.
   */
  expectedInputCost(prompt: Prompt, provider = this.a.dep.provider): bigint {
    return BigInt(inputTokens(prompt)) * (this.quotedInput.get(provider) ?? this.maxInputPricePerToken);
  }

  /**
   * Stops before any money is locked when the server at the provider's URL says it is another provider,
   * or asks more than Pepe's caps. What it says is only a hint, so a match proves nothing: channel-guard
   * still decides who may be paid, and `ask` checks the price again on "ready", which is the one that counts.
   */
  checkAnnounced(said: Announcement, provider = this.a.dep.provider): void {
    const stop = (why: string) => {
      throw new Error(`${why}; no channel was opened or topped up`);
    };
    if (said.address !== undefined && said.address !== provider) {
      stop(`the provider at this URL is ${said.address}, but Pepe is set to pay ${provider}: check PROVIDER_URL and PROVIDER_ADDRESS`);
    }
    if (said.price !== undefined && said.price > this.maxPricePerToken) stop(`the provider asks ${said.price} per token, more than the ${this.maxPricePerToken} Pepe accepts`);
    if (said.inputPrice !== undefined && said.inputPrice > this.maxInputPricePerToken) {
      stop(`the provider asks ${said.inputPrice} per input token, more than the ${this.maxInputPricePerToken} Pepe accepts`);
    }
  }

  /** The channel Pepe pays this provider through: the newest open one. */
  current(provider = this.a.dep.provider): SavedChannel | undefined {
    return this.book
      .all()
      .filter((c) => c.provider === provider && c.status === "open")
      .pop();
  }

  /** Every channel Pepe has written down for this provider, closed ones included, oldest first. */
  channels(provider = this.a.dep.provider): SavedChannel[] {
    return this.book.all().filter((c) => c.provider === provider);
  }

  private serial<T>(provider: string, job: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(provider) ?? Promise.resolve()).then(job, job);
    const tail = run.catch(() => {});
    this.locks.set(provider, tail);
    void tail.then(() => {
      if (this.locks.get(provider) === tail) this.locks.delete(provider);
    });
    return run;
  }

  /**
   * The voucher key channel-guard lets Pepe open channels for (hex). The owner can change it.
   * A guard older than v5 pins none: then any key Pepe holds is accepted.
   */
  async pinnedKey(): Promise<string> {
    const p = (await this.a.sb.read(this.a.dep.channelGuard, "params", xdr.ScVal.scvU32(this.a.dep.agentRuleId), new Address(this.a.dep.pepeAccount).toScVal())) as {
      commitment_key?: Uint8Array;
    };
    return p?.commitment_key ? Buffer.from(p.commitment_key).toString("hex") : this.a.commitment.publicHex;
  }

  /**
   * Settles records whose open may or may not have landed: one found on chain is open, one still
   * missing after the open could have landed is closed. Network errors leave it pending. The time is
   * the chain's, from the same RPC: a node that is behind, or a wrong clock here, settles nothing.
   * One closed that way is looked for again for an hour, and at every `reclaim` (`all`).
   */
  async reconcile(provider?: string, log: (s: string) => void = () => {}, all = false): Promise<void> {
    for (const c of this.book.all()) {
      if (provider !== undefined && c.provider !== provider) continue;
      // Books from before `unproven` do not say how a record without any transaction was closed.
      const lost = c.status === "closed" && !!c.salt && !c.openTx && !c.closeTx && !c.refundTx && (all ? c.unproven !== false : c.unproven === true && Math.abs(Date.now() - c.createdAt) < LOOK_AGAIN_MS);
      if (c.status !== "pending" && !lost) continue;
      try {
        const st = await readChannel(this.a.sb, c.channel);
        if (lost && emptied(st)) {
          this.book.patch(c.channel, { unproven: false });
          continue;
        }
        if (lost && c.unproven !== true) this.book.patch(c.channel, { unproven: true });
        this.book.patch(c.channel, { status: "open" });
        log(`found channel ${c.channel} on chain: its open landed although its answer was lost`);
      } catch (e) {
        if (c.status === "pending" && notFound(e) && (await this.tooLateToLand(c))) this.book.patch(c.channel, { status: "closed", unproven: true });
      }
    }
  }

  /** Whether the RPC has seen a ledger that closed after this open's time ran out. */
  private async tooLateToLand(c: SavedChannel): Promise<boolean> {
    try {
      const { closeTime } = await this.a.sb.server.getLatestLedger();
      const chainNow = closeTime === undefined ? Date.now() : Number(closeTime) * 1000;
      return chainNow - c.createdAt > PENDING_MS || c.createdAt - chainNow > CLOCK_ERROR_MS;
    } catch {
      return false;
    }
  }

  /**
   * Reuses the open channel to this provider if it still has balance, else opens a new one.
   * With `atLeast`, a channel with less than that left is topped up with `deposit` first, so a
   * long answer is not cut. channel-guard counts top-ups in the same daily budget.
   * A channel whose voucher key is no longer the one the owner pins is never topped up: Pepe
   * leaves it for `reclaim` and opens a new one. It does the same with an empty channel that
   * channel-guard has no record of.
   */
  ensureChannel(deposit: bigint, provider = this.a.dep.provider, log: (s: string) => void = () => {}, atLeast = 0n): Promise<SavedChannel> {
    return this.serial(provider, () => this.ensureNow(deposit, provider, log, atLeast));
  }

  private async ensureNow(deposit: bigint, provider: string, log: (s: string) => void, atLeast: bigint): Promise<SavedChannel> {
    await this.reconcile(provider, log);
    const saved = this.current(provider);
    const [st, pinned] = await Promise.all([
      saved
        ? readChannel(this.a.sb, saved.channel).catch((e: unknown) => {
            // Only "this contract does not exist" justifies a new channel. On a network error,
            // opening one would lock a second deposit.
            if (notFound(e)) return undefined;
            throw new Error(`cannot read Pepe's channel right now: ${(e as Error).message}`);
          })
        : undefined,
      this.pinnedKey(),
    ]);
    if (saved) {
      const reuse = await this.reuse(saved, st, pinned, deposit, log, atLeast);
      if (reuse) return reuse;
    }
    const busy = (channel: string) => new Error(`an open of channel ${channel} to this provider may still land; try again in a few minutes`);
    // Only a new open is held up by one in flight: a usable open channel is used above either way.
    const inFlight = this.channels(provider).find((c) => c.status === "pending");
    if (inFlight) {
      // Another process (or a lost answer) may still land this open. A second one would lock a second deposit.
      throw busy(inFlight.channel);
    }
    const commitment = this.a.commitment;
    if (commitment.publicHex !== pinned) {
      throw new Error(
        `the owner pinned voucher key ${pinned.slice(0, 8)}… in channel-guard, but Pepe's COMMITMENT_SECRET_HEX is for ${commitment.publicHex.slice(0, 8)}…: ` +
          "install the new voucher key before Pepe opens a channel",
      );
    }
    const salt = randomBytes(32);
    const predicted = channelAddress(this.a.dep.factory, this.a.dep.pepeAccount, salt, this.a.sb.passphrase);
    // Written down before the open is sent: if the answer is lost, Pepe still knows where its money went.
    const rec: SavedChannel = { channel: predicted, provider, commitmentPublicHex: commitment.publicHex, signed: "0", status: "pending", salt: salt.toString("hex"), createdAt: Date.now(), deposited: deposit.toString() };
    const other = this.book.claim(rec);
    if (other?.status === "pending") throw busy(other.channel);
    // Another process opened one while this one was asking the RPC: use that one.
    if (other) return this.ensureNow(deposit, provider, log, atLeast);
    log(`opening a channel with ${provider.slice(0, 6)}… for ${usdc(deposit)} USDC (checked by channel-guard)`);
    let opened: Awaited<ReturnType<typeof openChannel>>;
    try {
      opened = await openChannel(this.a.sb, this.a.agent, { provider, amount: deposit, refundWaitingPeriod: REFUND_WAIT, commitment, salt });
    } catch (e) {
      const landed = await readChannel(this.a.sb, predicted).then(
        () => true,
        (r: unknown) => (notFound(r) ? false : undefined),
      );
      if (landed) {
        log(`the open's answer was lost, but channel ${predicted} is on chain`);
        return this.book.patch(predicted, { status: "open" })!;
      }
      // Refused or failed for sure (a contract error, or the transaction expired): nothing was locked.
      // Anything less sure stays pending, and `reconcile` settles it.
      if (landed === false && e instanceof SorobanError && e.didNothing) this.book.patch(predicted, { status: "closed", unproven: false });
      throw e;
    }
    const { channel, tx } = opened;
    if (channel !== predicted) {
      // Never expected (the address follows from the salt), but the chain's answer wins.
      this.book.put({ ...rec, channel, status: "open", openTx: tx.hash, salt: undefined });
      this.book.patch(predicted, { status: "closed", unproven: false });
    } else this.book.patch(channel, { status: "open", openTx: tx.hash });
    log(`channel ${channel} open, tx ${tx.hash}`);
    return this.book.get(channel)!;
  }

  /** The saved channel if Pepe can keep paying through it (topped up if needed), else undefined. */
  private async reuse(saved: SavedChannel, st: ChannelState | undefined, pinned: string, deposit: bigint, log: (s: string) => void, atLeast: bigint): Promise<SavedChannel | undefined> {
    if (!st) {
      log(`channel ${saved.channel} is not on chain any more; Pepe leaves it for reclaim`);
      this.book.patch(saved.channel, { status: "closing" });
      return undefined;
    }
    if (st.closeEffectiveAt !== undefined || st.balance === 0n) {
      this.book.patch(saved.channel, { status: emptied(st) ? "closed" : "closing" });
      return undefined;
    }
    const key = st.commitmentKey || saved.commitmentPublicHex;
    if (key !== pinned) {
      // The owner rotated the voucher key: money must not go on into a channel the old key controls.
      log(`channel ${saved.channel} checks an old voucher key; Pepe stops using it (pnpm reclaim takes the rest back) and opens a new one`);
      this.book.patch(saved.channel, { status: "closing" });
      return undefined;
    }
    // Read again: another process may have topped it up, or signed, while this one asked the RPC.
    const now = this.book.get(saved.channel) ?? saved;
    const deposited = BigInt(now.deposited ?? 0) > st.deposited ? BigInt(now.deposited!) : st.deposited;
    const left = deposited - BigInt(now.signed);
    if (left > 0n && left >= atLeast) return this.deposited(now, deposited);
    // Signed above the deposit: a top-up would only go to what is already signed, and still not pay for an answer.
    if (atLeast > 0n && left >= 0n) {
      let total = deposited;
      try {
        const tx = await topUp(this.a.sb, this.a.agent, saved.channel, deposit);
        total += deposit;
        log(`topped the channel up with ${usdc(deposit)} USDC (checked by channel-guard), tx ${tx.hash}`);
      } catch (e) {
        // Refused (budget spent, or frozen): what is already in the channel can still be used.
        if (left <= 0n) {
          if (!unknownToGuard(e, this.a.dep.channelGuard)) throw e;
          // channel-guard has no record of this one channel, so no later top-up would pass either. A new open may.
          log(`channel ${saved.channel} is empty and channel-guard does not know it (#4109); Pepe stops using it and opens a new one`);
          this.book.patch(saved.channel, { status: "closing" });
          return undefined;
        }
        log(`no top-up (${(e as Error).message.split("\n")[0]}); ${usdc(left)} USDC left in the channel`);
      }
      return this.deposited(now, total);
    }
    // All of it is signed away: the provider cashes it when the channel closes. Pepe opens a new one.
    this.book.patch(saved.channel, { status: "closing" });
    return undefined;
  }

  /** The channel's record, once it says how much is deposited: `ask` never signs above it. */
  private deposited(c: SavedChannel, amount: bigint): SavedChannel {
    if (c.deposited === amount.toString()) return c;
    return this.book.patch(c.channel, { deposited: amount.toString() }) ?? { ...c, deposited: amount.toString() };
  }

  /**
   * The provider vanished, or Pepe is done with it: get the money back without
   * the provider's help. For every channel to this provider that is not closed,
   * Pepe starts the close, the provider gets the refund waiting period to cash
   * Pepe's last voucher (that is the provider's protection), then Pepe takes
   * back everything left. channel-guard allows both calls only on channels it saw Pepe open.
   */
  async reclaim(log: (s: string) => void = () => {}, provider = this.a.dep.provider, pollMs = 4000): Promise<ReclaimResult> {
    await this.reconcile(provider, log, true);
    // Pending ones too: reconcile settles most, and one it could not reach may have landed by now.
    const todo = this.channels(provider).filter((c) => c.status !== "closed");
    if (!todo.length) throw new Error("Pepe has no channel with this provider");
    const balanceOf = async () => BigInt((await this.a.sb.read(this.a.dep.usdc, "balance", new Address(this.a.dep.pepeAccount).toScVal())) as bigint);
    const before = await balanceOf();

    interface Job { c: SavedChannel; st: ChannelState; start: ChannelState; closeTx?: string; refundTx?: string }
    const jobs: Job[] = [];
    const failures: string[] = [];
    for (const c of todo) {
      try {
        const st = await readChannel(this.a.sb, c.channel).catch((e: unknown) => {
          if (c.status === "pending" && notFound(e)) throw new Error("its open has not landed (yet); run reclaim again in a few minutes");
          throw e;
        });
        if (emptied(st)) {
          this.book.patch(c.channel, { status: "closed" });
          continue;
        }
        if (st.balance === 0n) throw new Error("the RPC says it is empty, but not that it was closed; run reclaim again");
        const job: Job = { c, st, start: st };
        if (st.closeEffectiveAt === undefined) {
          log(`starting the close of ${c.channel.slice(0, 6)}… from Pepe's account (checked by channel-guard)`);
          job.closeTx = (await closeStart(this.a.sb, this.a.agent, c.channel)).hash;
          this.book.patch(c.channel, { status: "closing", closeTx: job.closeTx });
          job.st = await readChannel(this.a.sb, c.channel);
          log(`close started in ${job.closeTx}; the provider has ${job.st.refundWaitingPeriod} ledgers to cash Pepe's last voucher`);
        } else this.book.patch(c.channel, { status: "closing" });
        jobs.push(job);
      } catch (e) {
        failures.push(`${c.channel}: ${(e as Error).message.split("\n")[0]}`);
      }
    }
    if (!jobs.length) {
      if (failures.length) throw new Error(`could not reclaim: ${failures.join("; ")}`);
      throw new Error(ALREADY_EMPTY);
    }
    for (let waiting = jobs; waiting.length; ) {
      const { sequence } = await this.a.sb.server.getLatestLedger();
      const next: Job[] = [];
      for (const j of waiting) {
        j.st = await readChannel(this.a.sb, j.c.channel);
        if (j.st.balance === 0n) log(`the provider cashed its last voucher (${usdc(j.st.withdrawn - j.start.withdrawn)} USDC) and the close sent the rest to Pepe`);
        else if (sequence < j.st.closeEffectiveAt!) next.push(j);
      }
      if (!next.length) break;
      const at = Math.max(...next.map((j) => j.st.closeEffectiveAt!));
      log(`waiting: ledger ${sequence} of ${at} (${at - sequence} left, about ${(at - sequence) * 5} s)`);
      await new Promise((r) => setTimeout(r, pollMs));
      waiting = next;
    }
    for (const j of jobs) {
      if (j.st.balance > 0n) {
        log("waiting period over: taking the rest back");
        j.refundTx = (await refund(this.a.sb, this.a.agent, j.c.channel)).hash;
      }
      j.st = await readChannel(this.a.sb, j.c.channel);
      this.book.patch(j.c.channel, { status: emptied(j.st) ? "closed" : "closing", refundTx: j.refundTx });
    }
    const refunded = (await balanceOf()) - before;
    log(`${usdc(refunded)} USDC back in Pepe's account${jobs.map((j) => (j.refundTx ? ` (refund ${j.refundTx})` : "")).join("")}`);
    for (const f of failures) log(`not reclaimed: ${f}`);
    const each = jobs.map((j): ReclaimResult => {
      const providerTook = j.st.withdrawn - j.start.withdrawn;
      return { channel: j.c.channel, closeTx: j.closeTx, refundTx: j.refundTx, refunded: j.start.balance - providerTook, providerTook };
    });
    const first = each[0]!;
    return { ...first, refunded, providerTook: each.reduce((n, r) => n + r.providerTook, 0n), ...(each.length > 1 ? { channels: each } : {}) };
  }

  /** Pepe admits it received tokens it has not signed for; the next request pays for them. */
  acknowledge(provider: string, unpaid: bigint): void {
    const c = this.current(provider);
    if (c && unpaid > 0n) this.book.addSigned(c.channel, unpaid);
  }

  /**
   * Asks for one answer and pays for it, voucher by voucher, over one WebSocket. No transaction is sent.
   *
   * 1. Open: names the channel, with Pepe's best voucher so far (`resume`), which settles what it already signed.
   * 2. Prove: signs the provider's random challenge, if it sends one. A proof moves no money.
   * 3. Ready: accepts one price, once. Refused here, before any voucher: a price above Pepe's caps, another
   *    idea of what is already paid, more old debt than Pepe takes on, more prompt tokens than Pepe counts.
   * 4. Tokens: counts them itself, from the text that arrived, and works out the new total.
   * 5. Pays: signs a voucher for that total, writes it in the channel book, and only then sends it. A crash
   *    in between leaves Pepe believing it paid more than it did, never less.
   * 6. Done, an error, a cancel or silence: hangs up. What arrived before a cancel is still paid.
   *
   * A voucher is cumulative, so signing one is agreeing to its whole amount. Pepe never signs past:
   * - the text it received, at the accepted price, plus the prompt's price and old debt accepted in step 3.
   *   A provider that claims more gets nothing further;
   * - its price caps (`maxPricePerToken`, `maxInputPricePerToken`);
   * - the cap for one request: twice `maxTokens` at Pepe's highest price, plus the prompt and the old debt;
   * - the channel's deposit, when the book knows it (every channel opened or reused by `ensureChannel`).
   */
  ask(url: string, c: SavedChannel, prompt: Prompt, maxTokens: number, ev: AskEvents = {}): Promise<AskResult> {
    // Nothing is sent and nothing is signed for a request that is already over.
    if (ev.signal?.aborted) return Promise.reject(new CancelledError());
    const signer = this.a.commitment;
    if (c.commitmentPublicHex !== signer.publicHex) {
      return Promise.reject(
        new Error(
          `channel ${c.channel} takes vouchers signed by ${c.commitmentPublicHex.slice(0, 8)}…, but Pepe's voucher key is ${signer.publicHex.slice(0, 8)}… ` +
            "(the owner rotated it): run `pnpm reclaim` to take this channel's money back",
        ),
      );
    }
    const passphrase = this.a.sb.passphrase;
    // setTimeout takes at most 2^31 - 1 ms (24 days), and fires at once above it.
    const totalMs = Math.min(ev.totalMs ?? Math.max(10 * 60_000, maxTokens * 1_000), 2 ** 31 - 1);
    const idleMs = ev.idleMs ?? (Number(process.env.LEASH_IDLE_MS) || 30_000);
    // Twice maxTokens at the accepted price: Pepe counts tokens from the text, which can run above the model's count.
    const capPerRequest = 2n * BigInt(maxTokens) * this.maxPricePerToken;
    // 0 until the provider's one "ready" is accepted. Pepe refuses a price of 0, so an accepted one is never 0.
    let price = 0n;
    let gotReady = false;
    let challenged = false;
    // What the prompt costs, once the provider's "ready" is accepted. Pepe counts the prompt's tokens itself.
    const promptTokens = inputTokens(prompt);
    let inputCost = 0n;
    let chargedTokens = 0;
    // The book may be newer than `c` if another request finished in between. Never start below either.
    const latest = this.book.get(c.channel);
    const start = latest && BigInt(latest.signed) > BigInt(c.signed) ? BigInt(latest.signed) : BigInt(c.signed);
    // The start may include a debt Pepe acknowledged and has signed nothing after.
    const debt = latest?.debt?.signed === start.toString() ? BigInt(latest.debt.amount) : 0n;
    // Never sign what the channel cannot pay. Unknown only for a record from an old book not used since.
    const deposited = [c.deposited, latest?.deposited].reduce<bigint | undefined>((m, x) => (x !== undefined && (m === undefined || BigInt(x) > m) ? BigInt(x) : m), undefined);
    // What the provider says earlier connections left unpaid, once Pepe accepts it on "ready".
    let carried = 0n;
    let signed = start;
    let received = 0;
    let vouchers = 0;
    let text = "";
    let model = "";
    const result = (more: Partial<AskResult> = {}): AskResult => {
      // The first voucher pays everything old, and `paid` is only this answer.
      const old = vouchers > 0 ? carried : 0n;
      const settled = vouchers > 0 ? debt + carried : 0n;
      return { text, tokens: received, vouchers, paid: signed - start - old, ...(settled > 0n ? { settled } : {}), ...(vouchers > 0 && chargedTokens > 0 ? { inputTokens: chargedTokens } : {}), model, finish: "stop", ...more };
    };

    const maxPayload = maxProviderMessageBytes(maxTokens);

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { maxPayload });
      let ended: string | undefined;
      let cancelled = false;
      let answer: AskResult | undefined;
      let idle: NodeJS.Timeout | undefined;
      const total = setTimeout(() => stop("the answer took too long"), totalMs);
      const quiet = () => {
        clearTimeout(idle);
        clearTimeout(total);
      };
      const fail = (e?: Error) => {
        quiet();
        // After "done" the answer stands, however the connection ends.
        if (answer) return resolve(answer);
        ev.signal?.removeEventListener("abort", hangUp);
        if (cancelled) reject(new CancelledError(result()));
        else {
          const why = ended !== undefined ? new Error(ended) : (e ?? new Error("the provider hung up before finishing"));
          reject(signed > start ? new PartlyPaidError(why, result()) : why);
        }
      };
      // Both handlers come first: every path below may close the socket, even before it is open.
      ws.on("error", (e: Error & { code?: string }) => {
        if (e.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") return stop(`the provider sent a message above ${maxPayload} bytes`);
        fail(e);
      });
      // Without this, a provider that hangs up would leave Pepe waiting forever.
      ws.on("close", () => fail());
      const stop = (reason: string) => {
        ended ??= reason;
        quiet();
        hangUpNow();
      };
      // The promise settles when the socket is really closed. A peer that never answers the close is cut off.
      const hangUpNow = () => {
        ws.close();
        setTimeout(() => ws.terminate(), 1_000).unref();
      };
      const finish = (reportedOutputTokens?: number, why: Finish = "stop") => {
        // From here on every message is ignored: text sent after "done" is not part of the answer, nor paid.
        answer = result({ reportedOutputTokens, finish: why });
        quiet();
        ev.signal?.removeEventListener("abort", hangUp);
        // Resolves once the socket is closed, so the provider has let go of the channel before the next request.
        hangUpNow();
      };
      const hangUp = () => {
        cancelled = true;
        stop("the request was cancelled");
      };
      // A provider that goes quiet would otherwise hold the channel (and the gateway's line) until the app
      // gives up. Only something new counts: a price, more text, or a payment due. Empty messages do not.
      const awake = () => {
        clearTimeout(idle);
        if (ended === undefined) idle = setTimeout(() => stop("the provider went silent"), idleMs);
      };
      awake();
      ev.signal?.addEventListener("abort", hangUp, { once: true });
      ws.on("open", () => {
        awake();
        const best = start > 0n ? signer.sign(c.channel, start, passphrase) : undefined;
        send(ws, { type: "open", channel: c.channel, prompt, maxTokens, resume: best && { amount: best.amount.toString(), sig: best.sig } });
      });
      ws.on("message", (raw) => {
        // After a cancel, Pepe still signs for the tokens that were on their way. Otherwise each
        // cancel would leave a small debt, until the provider stops serving the channel.
        if (answer || (ended !== undefined && !cancelled)) return;
        const msg = parseProviderMsg(String(raw));
        if (!msg) return stop("bad message from the provider");
        try {
          onMessage(msg);
        } catch (e) {
          stop(`bad message from the provider: ${(e as Error).message}`);
        }
      });
      const onMessage = (msg: ProviderMsg) => {
        switch (msg.type) {
          case "challenge":
            // Only a voucher signs money away; this proves to the provider who is asking (see protocol.ts).
            if (challenged || gotReady) return stop("the provider sent a challenge out of turn");
            challenged = true;
            awake();
            return send(ws, { type: "proof", sig: signer.prove(c.channel, msg.nonce, passphrase) });
          case "ready": {
            // One price per answer: a second "ready" would change what the tokens already received cost.
            if (gotReady) return stop("the provider sent a second ready");
            gotReady = true;
            const asked = BigInt(msg.pricePerToken);
            model = msg.model;
            if (asked <= 0n) return stop("the provider sent an invalid price");
            if (asked > this.maxPricePerToken) return stop(`the provider asks ${asked} per token, more than the ${this.maxPricePerToken} Pepe accepts`);
            if (BigInt(msg.paid) !== start) return stop(`the provider says ${msg.paid} is paid, but Pepe signed ${start}`);
            const unpaid = BigInt(msg.unpaid ?? 0);
            // At Pepe's own maximum price: the debt may be from before the provider lowered its price.
            if (unpaid + BigInt(latest?.carried ?? 0) > MAX_CARRIED_TOKENS * this.maxPricePerToken) {
              const why = `the provider says ${unpaid} is unpaid from earlier answers, more than Pepe accepts on one channel`;
              if (this.channels(c.provider).some((x) => x.left !== undefined && Date.now() - Number(x.left) < LEAVE_AGAIN_MS)) {
                return stop(`${why}; Pepe already changed channel for this in the last 24 hours, so it keeps this one and opens no other`);
              }
              // The next request opens another channel; `pnpm reclaim` takes this one's money back.
              this.book.patch(c.channel, { status: "closing", left: Date.now().toString() });
              return stop(`${why}; Pepe stops using this channel (pnpm reclaim takes the rest back)`);
            }
            if (msg.inputPricePerToken !== undefined && msg.inputTokens !== undefined) {
              const inputPrice = BigInt(msg.inputPricePerToken);
              if (inputPrice > this.maxInputPricePerToken) {
                return stop(`the provider asks ${inputPrice} per input token, more than the ${this.maxInputPricePerToken} Pepe accepts`);
              }
              if (msg.inputTokens > promptTokens) return stop(`the provider counts ${msg.inputTokens} input tokens, but the prompt has ${promptTokens}`);
              inputCost = BigInt(msg.inputTokens) * inputPrice;
              if (inputPrice > 0n) chargedTokens = msg.inputTokens;
            }
            // Set only now: after a cancel Pepe still reads messages, and must not pay a price it refused.
            price = asked;
            carried = unpaid;
            awake();
            this.quoted.set(c.provider, price);
            this.quotedInput.set(c.provider, msg.inputPricePerToken === undefined ? 0n : BigInt(msg.inputPricePerToken));
            return;
          }
          case "tokens": {
            // Pepe counts the tokens itself from the text it actually received.
            if (price === 0n) return stop("tokens before a price");
            const tokens = estimateTokens(text + msg.text) - received;
            // The prompt's price, once accepted on "ready", is part of every amount. A provider that
            // charges for it asks first with a "tokens" message with no text, before the model runs.
            const amount = start + carried + inputCost + BigInt(received + tokens) * price;
            if (BigInt(msg.owed) > amount) {
              return stop(`provider claims ${msg.owed} but only ${amount} was delivered; refusing to pay`);
            }
            if (amount - start > capPerRequest + inputCost + carried) {
              return stop("per-request cap reached");
            }
            if (deposited !== undefined && amount > deposited) return stop("the channel's deposit does not cover more text");
            if (msg.text || amount !== signed) awake();
            // Only text Pepe agrees to pay for is kept and shown.
            text += msg.text;
            received += tokens;
            if (msg.text) ev.onText?.(msg.text);
            if (amount === signed) return; // a few letters more, but not yet another token
            const t0 = performance.now();
            const v = signer.sign(c.channel, amount, passphrase);
            const signMs = performance.now() - t0;
            // Saved before it is sent: after a crash Pepe must never think it signed less than it did.
            try {
              this.book.raiseSigned(c.channel, amount, vouchers === 0 ? carried : 0n);
            } catch (e) {
              // A local storage failure (lock held, disk full), not the provider's fault. Nothing unsaved is sent.
              // The code only: the gateway passes this on to its apps, and the full text holds a local path.
              return stop(`could not save the voucher locally: ${(e as NodeJS.ErrnoException).code ?? (/^another process/.test((e as Error).message) ? "another process holds Pepe's channel book" : "Pepe's channel book is damaged")}`);
            }
            signed = amount;
            send(ws, { type: "voucher", amount: v.amount.toString(), sig: v.sig });
            vouchers++;
            ev.onVoucher?.(amount, tokens, signMs);
            return;
          }
          case "done":
            if (price === 0n) return stop("done before a price");
            return finish(msg.outputTokens, msg.finish === "length" ? "length" : "stop");
          case "error":
            return stop(`provider: ${msg.reason}`);
        }
      };
    });
  }
}
