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
  /** How long the provider may stay silent before Pepe gives up. Defaults to LEASH_IDLE_MS, else 30 s. */
  idleMs?: number;
}

export interface AskResult {
  text: string;
  tokens: number;
  vouchers: number;
  paid: bigint;
  /** What this answer's vouchers paid on top of `paid`: tokens an earlier stream left unpaid. Missing when there were none. */
  settled?: bigint;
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

/** How long an open can still land after it was sent: the transaction is valid 120 s, Pepe waits 130 s. */
export const PENDING_MS = 180_000;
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

const notFound = (e: unknown) => (e as { code?: number }).code === 404;
/** channel-guard's #4109 UnknownChannel: the refusal is about this channel, not about Pepe's budget or a freeze. */
const unknownToGuard = (e: unknown, guard: string) => e instanceof SorobanError && e.contractId === guard && e.contractCode === 4109;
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

  /**
   * What this prompt should cost at the input price the provider last asked, or at Pepe's cap
   * before the first answer. Added to a top-up, so a charged prompt does not leave too little
   * for the answer.
   */
  expectedInputCost(prompt: Prompt, provider = this.a.dep.provider): bigint {
    return BigInt(inputTokens(prompt)) * (this.quotedInput.get(provider) ?? this.maxInputPricePerToken);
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
   * Settles records whose open may or may not have landed: one found on chain is open,
   * one still missing after the open could have landed is closed. Network errors leave it pending.
   */
  async reconcile(provider?: string, log: (s: string) => void = () => {}): Promise<void> {
    for (const c of this.book.all()) {
      if (c.status !== "pending" || (provider !== undefined && c.provider !== provider)) continue;
      try {
        await readChannel(this.a.sb, c.channel);
        this.book.patch(c.channel, { status: "open" });
        log(`found channel ${c.channel} on chain: its open landed although its answer was lost`);
      } catch (e) {
        if (notFound(e) && Date.now() - c.createdAt > PENDING_MS) this.book.patch(c.channel, { status: "closed" });
      }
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
    // Only a new open is held up by one in flight: a usable open channel is used above either way.
    const inFlight = this.channels(provider).find((c) => c.status === "pending");
    if (inFlight) {
      // Another process (or a lost answer) may still land this open. A second one would lock a second deposit.
      throw new Error(`an open of channel ${inFlight.channel} to this provider may still land; try again in a few minutes`);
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
    const rec: SavedChannel = { channel: predicted, provider, commitmentPublicHex: commitment.publicHex, signed: "0", status: "pending", salt: salt.toString("hex"), createdAt: Date.now() };
    this.book.put(rec);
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
      if (landed === false && e instanceof SorobanError) this.book.patch(predicted, { status: "closed" });
      throw e;
    }
    const { channel, tx } = opened;
    if (channel !== predicted) {
      // Never expected (the address follows from the salt), but the chain's answer wins.
      this.book.put({ ...rec, channel, status: "open", openTx: tx.hash, salt: undefined });
      this.book.patch(predicted, { status: "closed" });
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
      this.book.patch(saved.channel, { status: st.balance === 0n ? "closed" : "closing" });
      return undefined;
    }
    const key = st.commitmentKey || saved.commitmentPublicHex;
    if (key !== pinned) {
      // The owner rotated the voucher key: money must not go on into a channel the old key controls.
      log(`channel ${saved.channel} checks an old voucher key; Pepe stops using it (pnpm reclaim takes the rest back) and opens a new one`);
      this.book.patch(saved.channel, { status: "closing" });
      return undefined;
    }
    const left = st.deposited - BigInt(saved.signed);
    if (left > 0n && left >= atLeast) return saved;
    if (atLeast > 0n) {
      try {
        const tx = await topUp(this.a.sb, this.a.agent, saved.channel, deposit);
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
      return this.book.get(saved.channel) ?? saved;
    }
    // All of it is signed away: the provider cashes it when the channel closes. Pepe opens a new one.
    this.book.patch(saved.channel, { status: "closing" });
    return undefined;
  }

  /**
   * The provider vanished, or Pepe is done with it: get the money back without
   * the provider's help. For every channel to this provider that is not closed,
   * Pepe starts the close, the provider gets the refund waiting period to cash
   * Pepe's last voucher (that is the provider's protection), then Pepe takes
   * back everything left. channel-guard allows both calls only on channels it saw Pepe open.
   */
  async reclaim(log: (s: string) => void = () => {}, provider = this.a.dep.provider, pollMs = 4000): Promise<ReclaimResult> {
    await this.reconcile(provider, log);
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
        if (st.balance === 0n) {
          this.book.patch(c.channel, { status: "closed" });
          continue;
        }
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
      throw new Error("this channel is already empty");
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
      this.book.patch(j.c.channel, { status: j.st.balance === 0n ? "closed" : "closing", refundTx: j.refundTx });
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
    const idleMs = ev.idleMs ?? (Number(process.env.LEASH_IDLE_MS) || 30_000);
    // Twice maxTokens at the accepted price: Pepe counts tokens from the text, which can run above the model's count.
    const capPerRequest = 2n * BigInt(maxTokens) * this.maxPricePerToken;
    // 0 until the provider's one "ready" is accepted. Pepe refuses a price of 0, so an accepted one is never 0.
    let price = 0n;
    let gotReady = false;
    // What the prompt costs, once the provider's "ready" is accepted. Pepe counts the prompt's tokens itself.
    const promptTokens = inputTokens(prompt);
    let inputCost = 0n;
    // The book may be newer than `c` if another request finished in between. Never start below either.
    const latest = this.book.get(c.channel);
    const start = latest && BigInt(latest.signed) > BigInt(c.signed) ? BigInt(latest.signed) : BigInt(c.signed);
    // The start may include a debt Pepe acknowledged and has signed nothing after.
    const debt = latest?.debt?.signed === start.toString() ? BigInt(latest.debt.amount) : 0n;
    let signed = start;
    let received = 0;
    let vouchers = 0;
    let text = "";
    let model = "";
    const partial = (): AskResult => ({ text, tokens: received, vouchers, paid: signed - start, model, finish: "stop" });

    const maxPayload = maxProviderMessageBytes(maxTokens);

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { maxPayload });
      let ended: string | undefined;
      let cancelled = false;
      let idle: NodeJS.Timeout | undefined;
      const fail = (e?: Error) => {
        clearTimeout(idle);
        ev.signal?.removeEventListener("abort", hangUp);
        if (cancelled) reject(new CancelledError(partial()));
        else reject(ended !== undefined ? new Error(ended) : (e ?? new Error("the provider hung up before finishing")));
      };
      // Both handlers come first: every path below may close the socket, even before it is open.
      ws.on("error", (e: Error & { code?: string }) => {
        if (e.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") return stop(`the provider sent a message above ${maxPayload} bytes`);
        fail(e);
      });
      // Without this, a provider that hangs up would leave Pepe waiting forever. No effect after "done".
      ws.on("close", () => fail());
      const stop = (reason: string) => {
        ended ??= reason;
        clearTimeout(idle);
        ws.close();
        // Rejects when the socket is really closed. A peer that never answers the close is cut off.
        setTimeout(() => ws.terminate(), 1_000).unref();
      };
      const finish = (reportedOutputTokens?: number, why: Finish = "stop") => {
        clearTimeout(idle);
        ev.signal?.removeEventListener("abort", hangUp);
        ws.close();
        resolve({ text, tokens: received, vouchers, paid: signed - start, ...(debt > 0n && vouchers > 0 ? { settled: debt } : {}), model, reportedOutputTokens, finish: why });
      };
      const hangUp = () => {
        cancelled = true;
        stop("the request was cancelled");
      };
      // A provider that goes quiet would otherwise hold the channel (and the gateway's line) until the app gives up.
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
        if (ended !== undefined && !cancelled) return;
        awake();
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
          case "ready": {
            // One price per answer: a second "ready" would change what the tokens already received cost.
            if (gotReady) return stop("the provider sent a second ready");
            gotReady = true;
            const asked = BigInt(msg.pricePerToken);
            model = msg.model;
            if (asked <= 0n) return stop("the provider sent an invalid price");
            if (asked > this.maxPricePerToken) return stop(`the provider asks ${asked} per token, more than the ${this.maxPricePerToken} Pepe accepts`);
            if (BigInt(msg.paid) !== start) return stop(`the provider says ${msg.paid} is paid, but Pepe signed ${start}`);
            if (msg.inputPricePerToken !== undefined && msg.inputTokens !== undefined) {
              const inputPrice = BigInt(msg.inputPricePerToken);
              if (inputPrice > this.maxInputPricePerToken) {
                return stop(`the provider asks ${inputPrice} per input token, more than the ${this.maxInputPricePerToken} Pepe accepts`);
              }
              if (msg.inputTokens > promptTokens) return stop(`the provider counts ${msg.inputTokens} input tokens, but the prompt has ${promptTokens}`);
              inputCost = BigInt(msg.inputTokens) * inputPrice;
            }
            // Set only now: after a cancel Pepe still reads messages, and must not pay a price it refused.
            price = asked;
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
            const amount = start + inputCost + BigInt(received + tokens) * price;
            if (BigInt(msg.owed) > amount) {
              return stop(`provider claims ${msg.owed} but only ${amount} was delivered; refusing to pay`);
            }
            if (amount - start > capPerRequest + inputCost) {
              return stop("per-request cap reached");
            }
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
              this.book.raiseSigned(c.channel, amount);
            } catch (e) {
              // A local storage failure (lock held, disk full), not the provider's fault. Nothing unsaved is sent.
              return stop(`could not save the voucher locally: ${(e as Error).message}`);
            }
            signed = amount;
            send(ws, { type: "voucher", amount: v.amount.toString(), sig: v.sig });
            vouchers++;
            ev.onVoucher?.(amount, tokens, signMs);
            return;
          }
          case "done":
            return finish(msg.outputTokens, msg.finish === "length" ? "length" : "stop");
          case "error":
            return stop(`provider: ${msg.reason}`);
        }
      };
    });
  }
}
