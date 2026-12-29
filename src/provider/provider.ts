/**
 * The AI provider: streams tokens to Pepe and requires a signed voucher for
 * every batch. Vouchers are verified locally (ed25519 over the commitment
 * bytes), so payment adds microseconds per token, not a blockchain round trip.
 * Only the best voucher is kept; the provider closes the channel with it
 * on-chain whenever it wants to cash out.
 *
 * Who is calling. A channel's address is public, so an open names a channel but proves nothing.
 * Before the provider holds the channel for a client or gives it a token of credit, the client signs
 * a fresh random challenge with the channel's voucher key. A saved voucher does not do: it can be
 * read on-chain once cashed, and sent again by anyone.
 *
 * A voucher is only worth something while the channel can still pay it. Once Pepe
 * starts a close, or the provider cashes out, nothing more is served on that
 * channel: the watcher ends its live answer, and the channel is read again before
 * every new window of credit, so a close the watcher has not seen yet costs at
 * most CREDIT_TOKENS tokens.
 *
 * Input tokens. A prompt above `maxInputTokens` is refused before the channel is read or
 * the model runs, and no voucher is asked for it. With `inputPricePerToken` above zero, the
 * prompt is paid before the model sees it: right after "ready" the provider sends a "tokens"
 * message with no text whose `owed` adds the prompt's price, and starts the model only once a
 * voucher pays it. No voucher within VOUCHER_TIMEOUT_MS ends the session with the model never
 * started, and nothing is left owed. So the prompt is never on credit: the provider's risk per
 * channel stays the credit window of output.
 */
import { type Keypair, StrKey, scValToNative, xdr } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { WebSocket } from "ws";
import { dataDir, type Deployment } from "../lib/config.ts";
import { Soroban, SorobanError, type SorobanOptions, type TxResult } from "../lib/soroban.ts";
import { readChannel, settleWith, verifyProof, verifyVoucher, type ChannelState, type Voucher } from "../lib/channel.ts";
import { estimateTokens, type Llm } from "../lib/llm.ts";
import { LIST_PRICE, parseAgentMsg, send, type AgentMsg, type Finish, type ProviderMsg } from "../lib/protocol.ts";
import { DEFAULT_MAX_INPUT_TOKENS, inputTokens } from "../lib/price.ts";
import { readJson, updateJson } from "../lib/json-file.ts";

/** Tokens the provider will stream ahead of payment. Bounds its risk to 32 tokens. */
export const CREDIT_TOKENS = 32;
/** Ledgers the provider needs to see a close and cash its voucher (about 5 s each; the watcher polls every 5 s). */
export const MIN_REFUND_WAIT = 6;
const VOUCHER_TIMEOUT_MS = 5_000;
/** How long a refused channel (unknown, not ours, closing) is answered from memory instead of the RPC. */
export const REFUSED_TTL_MS = 30_000;
const MAX_REFUSED = 10_000;
/** How long a socket has to answer our close before it is cut off. A peer that vanished never answers. */
const CLOSE_MS = 1_000;
/** Channels the watcher reads at once, so one slow answer does not hold up the others. */
const READS_AT_ONCE = 8;
/** A channel this provider will not serve. Its message goes to the client; any other error's does not. */
class Refused extends Error {}

/** One wrong "balance 0" from an RPC must not hide a channel from the watcher. */
const EMPTY_READS = 2;

interface ChannelBook {
  state: ChannelState;
  best?: Voucher;
  /** Delivered on this channel and never paid. */
  unpaid: bigint;
  cashing?: boolean;
  /** Passes in a row that saw nothing left on-chain. After EMPTY_READS the watcher ignores the channel. */
  emptyReads?: number;
  /** A close has started, or the provider cashed out: nothing more is served or accepted on it. */
  closing?: boolean;
}

/** One connection being served. Amounts are cumulative for the channel. */
interface Session {
  channel: string;
  /** Set once the client has proved it holds the voucher key: from then on it has the channel. */
  book?: ChannelBook;
  paid: bigint;
  /** What this connection may be paid up to. It starts with what earlier connections left unpaid. */
  owed: bigint;
  /** The prompt's price, billed in `owed` and not yet covered by a voucher. */
  inputUnpaid: bigint;
  abort: AbortController;
  paymentArrived?: () => void;
  proofArrived?: (sig: string) => void;
  /** Ends the connection, telling Pepe why. `detail` (an error's own text, a file path) stays on this machine. */
  end: (reason: string, detail?: unknown) => void;
}

interface SavedVoucher {
  amount: string;
  sig: string;
  unpaid?: string;
}

export interface ProviderOptions {
  /** Whether a close has started on the channel. Default: one RPC read of the channel's storage (or `read`, when given). */
  closing?: (channel: string) => Promise<boolean>;
  /** A channel the RPC does not know is looked up once more after this many ms: it may have just been opened. */
  recheckMs?: number;
  /** How long the client has to send its proof, or a voucher the provider waits for. Default 5,000. */
  voucherMs?: number;
  /** After "done", the socket is closed this many ms later if the agent has not hung up. Default 5,000. */
  afterDoneMs?: number;
  /** For the provider's own transactions (cashing vouchers). Tests pass a fake RPC. */
  soroban?: SorobanOptions;
  /** USDC base units asked per output token. Default: LIST_PRICE (0.0001 USDC). The servers pass PRICE_PER_TOKEN from the environment. */
  pricePerToken?: bigint;
  /** The longest prompt served, in tokens (5 characters each). Default: DEFAULT_MAX_INPUT_TOKENS (4,000), the most an open can carry. The server passes MAX_INPUT_TOKENS. */
  maxInputTokens?: number;
  /** USDC base units asked per input token, paid before the model runs. Default 0: the prompt is free. The server passes INPUT_PRICE_PER_TOKEN. */
  inputPricePerToken?: bigint;
}

/**
 * The provider's protection when Pepe closes a channel alone: cash the best voucher
 * if it pays more than what was already withdrawn. Only the refund waiting period is
 * sure: after it Pepe can take everything back at any moment. Until it does, the
 * contract still pays the voucher, so the provider keeps trying.
 */
export function shouldCash(state: Pick<ChannelState, "withdrawn" | "closeEffectiveAt" | "balance">, best: Pick<Voucher, "amount"> | undefined): boolean {
  return !!best && state.closeEffectiveAt !== undefined && state.balance > 0n && best.amount > state.withdrawn;
}

/** A channel stops backing vouchers once a close has started or nothing is left in it. */
export function isClosing(state: Pick<ChannelState, "closeEffectiveAt" | "balance">): boolean {
  return state.closeEffectiveAt !== undefined || state.balance === 0n;
}

/**
 * One RPC call: whether the channel's own storage records a close. Both Pepe's
 * close_start and a close by the provider write it, and it is never removed.
 */
export async function closeStarted(sb: Pick<Soroban, "server">, channel: string): Promise<boolean> {
  const entry = await sb.server.getContractData(channel, xdr.ScVal.scvLedgerKeyContractInstance());
  const data = entry.val;
  if (data.type !== "contractData" || data.contractData.val.type !== "scvContractInstance") throw new Error(`${channel} is not a deployed contract`);
  return (data.contractData.val.instance.storage ?? []).some((e) => {
    const key = scValToNative(e.key) as unknown;
    return (Array.isArray(key) ? key[0] : key) === "CloseEffectiveAtLedger";
  });
}

/** The RPC's answer for a contract that does not exist, as opposed to no answer at all. */
const isMissing = (e: unknown) => (e as { code?: unknown } | undefined)?.code === 404 || /not a deployed contract/.test(String((e as Error | undefined)?.message));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface ProviderEvents {
  onVoucher?(v: Voucher, tokens: number): void;
  onReject?(channel: string, reason: string): void;
  /** The watcher saw Pepe start a close and cashed the best voucher in time. */
  onCashed?(channel: string, amount: bigint, tx: TxResult): void;
}

export class Provider {
  readonly sb: Soroban;
  private readonly books = new Map<string, ChannelBook>();
  /** The connection serving each channel. One at a time, so two answers never share the credit window. */
  private readonly live = new Map<string, Session>();
  /** Channels refused recently, answered without asking the RPC again. */
  private readonly refused = new Map<string, { reason: string; until: number }>();
  private readonly file: string;
  private readonly read: (channel: string) => Promise<ChannelState>;
  private readonly closing: (channel: string) => Promise<boolean>;
  private readonly recheckMs: number;
  private readonly voucherMs: number;
  private readonly afterDoneMs: number;
  /** Channels with a change that is not on disk yet. While there is one, nothing new is served. */
  private readonly unsaved = new Set<string>();
  /** USDC base units per output token, sent to Pepe in "ready". */
  readonly pricePerToken: bigint;
  /** The longest prompt served, in tokens. */
  readonly maxInputTokens: number;
  /** USDC base units per input token. 0: the prompt is free. */
  readonly inputPricePerToken: bigint;

  constructor(
    readonly dep: Deployment,
    readonly keypair: Keypair,
    readonly events: ProviderEvents,
    readonly llm: Llm,
    /** How to read a channel; replaced in tests. */
    read?: (channel: string) => Promise<ChannelState>,
    options: ProviderOptions = {},
  ) {
    this.sb = new Soroban(dep, keypair, false, options.soroban);
    this.read = read ?? ((c) => readChannel(this.sb, c));
    // Between windows of credit only a close matters, and the channel's storage says it in one call.
    this.closing = options.closing ?? (read ? async (c) => isClosing(await read(c)) : (c) => closeStarted(this.sb, c));
    this.recheckMs = options.recheckMs ?? 1_000;
    this.voucherMs = options.voucherMs ?? VOUCHER_TIMEOUT_MS;
    this.afterDoneMs = options.afterDoneMs ?? VOUCHER_TIMEOUT_MS;
    this.pricePerToken = options.pricePerToken ?? LIST_PRICE;
    if (this.pricePerToken <= 0n) throw new Error("the price per token must be above zero");
    this.maxInputTokens = options.maxInputTokens ?? DEFAULT_MAX_INPUT_TOKENS;
    if (!Number.isSafeInteger(this.maxInputTokens) || this.maxInputTokens < 1) throw new Error("the input token limit must be a whole number above zero");
    this.inputPricePerToken = options.inputPricePerToken ?? 0n;
    if (this.inputPricePerToken < 0n) throw new Error("the price per input token cannot be negative");
    // One voucher book per provider; the first keeps its original file name.
    this.file = join(dataDir(), keypair.publicKey() === dep.provider ? "provider-vouchers.json" : `provider-vouchers-${keypair.publicKey().slice(0, 8)}.json`);
    this.load();
  }

  get address(): string {
    return this.keypair.publicKey();
  }

  bestVoucher(channel: string): Voucher | undefined {
    return this.books.get(channel)?.best;
  }

  /**
   * Every channel this provider knows, open ones first. No RPC call: the status is what the watcher last
   * saw, so after a restart, or a close, it takes two of its passes (about 10 s) to say "closed".
   */
  channels(): { channel: string; status: "open" | "closing" | "closed"; paid: string; deposited: string }[] {
    const order = { open: 0, closing: 1, closed: 2 };
    return [...this.books.values()]
      .map((b) => ({
        channel: b.state.channel,
        status: (b.emptyReads ?? 0) >= EMPTY_READS ? ("closed" as const) : b.closing ? ("closing" as const) : ("open" as const),
        paid: (b.best?.amount ?? 0n).toString(),
        deposited: (b.state.deposited ?? 0n).toString(),
      }))
      .sort((x, y) => order[x.status] - order[y.status]);
  }

  /** Checks the channel on-chain before serving: our channel code, paying this provider, in USDC, still open. */
  private async admit(channel: string): Promise<ChannelBook> {
    const remembered = this.refused.get(channel);
    if (remembered && remembered.until > Date.now()) throw new Refused(remembered.reason);
    if (this.books.get(channel)?.closing) throw new Refused("channel is closing");
    const state = await this.readKnown(channel);
    const why = this.refusal(state);
    if (why) {
      this.refuse(channel, why);
      throw new Refused(why);
    }
    const book = this.books.get(channel) ?? { state, unpaid: 0n };
    book.state = state;
    this.books.set(channel, book);
    return book;
  }

  /** Why this provider will not serve the channel, if it will not. All of these are for good. */
  private refusal(state: ChannelState): string | undefined {
    // Any contract can claim to pay us. Only the known channel code is sure to honour a voucher.
    if (state.wasmHash !== this.dep.channelWasmHash) return "not a known channel contract";
    if (state.to !== this.address) return "channel does not pay this provider";
    if (state.token !== this.dep.usdc) return "channel is not in USDC";
    if (state.closeEffectiveAt !== undefined) return "channel is closing";
    if (state.refundWaitingPeriod < MIN_REFUND_WAIT) return `refund wait is too short to cash in (needs ${MIN_REFUND_WAIT} ledgers)`;
    return undefined;
  }

  /** Reads a channel. One the RPC does not know is looked up once more, then remembered as unknown. */
  private async readKnown(channel: string): Promise<ChannelState> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.read(channel);
      } catch (e) {
        // The contract exists but does not answer like a channel (no balance(), say): that will not change.
        if (e instanceof SorobanError) {
          this.refuse(channel, "not a known channel contract");
          throw new Refused("not a known channel contract");
        }
        if (!isMissing(e)) throw e; // no answer from the RPC: nothing to remember
        if (attempt === 2) {
          this.refuse(channel, "unknown channel");
          throw new Refused("unknown channel");
        }
        // A channel opened a moment ago may not have reached this RPC node yet.
        await sleep(this.recheckMs);
      }
    }
  }

  private refuse(channel: string, reason: string): void {
    if (this.refused.size >= MAX_REFUSED) this.refused.clear();
    this.refused.set(channel, { reason, until: Date.now() + REFUSED_TTL_MS });
  }

  /** Serves nothing more on the channel: ends its live answer and refuses its vouchers from now on. */
  private markClosing(channel: string): void {
    const book = this.books.get(channel);
    if (book) book.closing = true;
    this.live.get(channel)?.end("channel is closing");
  }

  handle(ws: WebSocket): void {
    let session: Session | undefined;
    let ended = false;
    const end = (reason: string, detail?: unknown) => {
      if (ended) return;
      ended = true;
      const full = detail === undefined ? reason : `${reason}: ${detail instanceof Error ? detail.message : String(detail)}`;
      if (session && this.events.onReject) this.events.onReject(session.channel, full);
      else if (detail !== undefined) console.error(`provider: ${full}`);
      send(ws, { type: "error", reason });
      session?.abort.abort();
      hangUp(ws);
    };
    ws.on("error", () => {
      // A protocol error (such as a message over the size limit, code 1009) has already sent its
      // close code: give it a moment to reach the agent, then drop the socket either way.
      if (ws.readyState === ws.CLOSING) setTimeout(() => ws.terminate(), CLOSE_MS).unref();
      else ws.terminate();
    });
    ws.on("close", () => {
      session?.abort.abort();
      // Only the connection that holds the channel may release it.
      if (session && this.live.get(session.channel) === session) this.live.delete(session.channel);
    });
    ws.on("message", (raw) => {
      // Already refused: what was still on its way must not start anything.
      if (ended) return;
      const msg = parseAgentMsg(String(raw));
      if (!msg) return end("malformed message");
      if (msg.type === "voucher") {
        const err = session?.book ? this.acceptVoucher(session, msg) : "no channel";
        if (err) return end(err);
        session?.paymentArrived?.();
        return;
      }
      if (msg.type === "proof") return session?.proofArrived ? session.proofArrived(msg.sig) : end("unexpected message");
      if (session) return end("unexpected message");
      // Only a contract address can be a channel: anything else never reaches the RPC.
      if (!StrKey.isValidContract(msg.channel)) return end("channel rejected: not a contract address");
      if (this.books.get(msg.channel)?.closing) return end("channel rejected: channel is closing");
      if (this.live.has(msg.channel)) return end("channel already in use");
      session = { channel: msg.channel, paid: 0n, owed: 0n, inputUnpaid: 0n, abort: new AbortController(), end };
      this.serve(ws, session, msg).catch((e: unknown) => end("internal error", e));
    });
  }

  /** Returns why the voucher is refused, or undefined if it was accepted. */
  private acceptVoucher(s: Session, msg: { amount: string; sig: string }): string | undefined {
    const amount = BigInt(msg.amount);
    if (amount <= s.paid) return `voucher ${amount} does not increase on ${s.paid}`;
    if (amount > s.owed) return `voucher ${amount} exceeds what is owed (${s.owed})`;
    return this.storeVoucher(s, amount, msg.sig);
  }

  private storeVoucher(s: Session, amount: bigint, sig: string): string | undefined {
    const book = s.book;
    if (!book) return "no channel";
    // Once a close has started, a new voucher may be worth nothing: the provider no longer counts on it.
    if (book.closing) return "channel is closing";
    const v: Voucher = { channel: s.channel, amount, sig };
    if (amount > book.state.deposited) return "voucher exceeds the channel deposit";
    if (!verifyVoucher(v, book.state.commitmentKey, this.sb.passphrase)) return "bad voucher signature";
    // The part of a voucher that pays for the prompt is not output tokens.
    // (bigints: Math.min does not take them.)
    let forOutput = amount - s.paid;
    if (forOutput > s.inputUnpaid) {
      forOutput -= s.inputUnpaid;
      s.inputUnpaid = 0n;
    } else {
      s.inputUnpaid -= forOutput;
      forOutput = 0n;
    }
    const newTokens = Number(forOutput / this.pricePerToken);
    s.paid = amount;
    book.best = v;
    this.setUnpaid(s);
    // Kept in memory and tried again later, but nothing more is served on a promise that is not on disk.
    if (!this.save(s.channel)) return "the provider could not save the voucher; it still counts, try again later";
    this.events.onVoucher?.(v, newTokens);
    return undefined;
  }

  /** What the channel owes for delivered text. A prompt not paid yet is not a debt: the model has not read it. */
  private setUnpaid(s: Session): void {
    if (s.book) s.book.unpaid = s.owed - s.paid - s.inputUnpaid;
  }

  /** Waits until `ok()` holds after a voucher. One deadline for all of it, so tiny vouchers do not extend it. */
  private paidUntil(s: Session, ok: () => boolean): Promise<boolean> {
    if (ok()) return Promise.resolve(true);
    // The other side may be gone for good: what it owes must be on disk even if this process dies now.
    this.save(s.channel);
    return this.wait(s, (done) => {
      s.paymentArrived = () => ok() && done(true);
      return () => {
        s.paymentArrived = undefined;
      };
    }).then((r) => r === true);
  }

  /** Resolves with what `start` hands to `done`, or undefined after `voucherMs` or when the session is over. */
  private wait<T>(s: Session, start: (done: (v: T) => void) => () => void): Promise<T | undefined> {
    return new Promise((resolve) => {
      const signal = s.abort.signal;
      const done = (v?: T) => {
        clearTimeout(t);
        signal.removeEventListener("abort", stop);
        clear();
        resolve(v);
      };
      const stop = () => done();
      const t = setTimeout(stop, this.voucherMs);
      const clear = start(done);
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
    });
  }

  /** Asks the client to sign a fresh nonce with the channel's voucher key. */
  private async proves(ws: WebSocket, s: Session, commitmentKey: string): Promise<boolean> {
    const nonce = randomBytes(32).toString("hex");
    const sig = this.wait<string>(s, (done) => {
      s.proofArrived = done;
      return () => {
        s.proofArrived = undefined;
      };
    });
    send(ws, { type: "challenge", nonce });
    const got = await sig;
    return got !== undefined && verifyProof(s.channel, nonce, got, commitmentKey, this.sb.passphrase);
  }

  /** Reads the channel again before more credit. Ends the session and returns true if a close has started. */
  private async closedNow(s: Session): Promise<boolean> {
    let closing: boolean;
    try {
      // Asked twice before a paid answer is cut: one RPC request that times out (10 s) says nothing about the
      // channel. No text goes out meanwhile. Two plain time-outs take about 20 s, under the 30 s Pepe waits for a
      // silent provider; with busy answers (503) in between it can take longer, and then Pepe hangs up first.
      closing = await this.closing(s.channel).catch(() => (s.abort.signal.aborted ? false : this.closing(s.channel)));
    } catch (e) {
      // No credit without a fresh look at the channel.
      s.end("could not check the channel on-chain", e);
      return true;
    }
    if (closing) this.markClosing(s.channel);
    return closing || s.abort.signal.aborted;
  }

  /**
   * Serves one answer on one channel. The order matters: each step protects the provider before the next one
   * costs it something.
   *
   * 1. The prompt's size, before anything is read or run.
   * 2. `admit`: the channel on-chain is known code, pays this provider, in USDC, and is not closing.
   * 3. Proof: the client signs a fresh challenge with the channel's voucher key. No credit before that.
   * 4. Takes the channel: one connection at a time, with no `await` between the last check and `live.set`.
   * 5. Old debt: `resume` settles what it can. The rest goes in "ready" as `unpaid`, for the first voucher.
   * 6. The prompt, if it is charged (and a debt that fills the credit window), is paid before the model runs.
   * 7. Streams. A batch is held back until the vouchers leave room for it.
   *
   * What the provider never goes past:
   * - CREDIT_TOKENS (32) of unpaid text per channel, not per request. One batch larger than that is sent only
   *   when everything before it is paid;
   * - what the deposit can still pay: `maxTokens` is cut to it;
   * - one credit window without a new look at the channel: before the next one it is read again, because a
   *   voucher on a closing channel may pay nothing;
   * - a voucher that is not on disk: if it cannot be saved, nothing more is served.
   */
  private async serve(ws: WebSocket, s: Session, msg: Extract<AgentMsg, { type: "open" }>): Promise<void> {
    // Before anything costs the provider: no channel read, no model, no voucher asked.
    const promptTokens = inputTokens(msg.prompt);
    if (promptTokens > this.maxInputTokens) {
      return s.end(`prompt too long: ${promptTokens} input tokens, this provider takes at most ${this.maxInputTokens}`);
    }
    const inputCost = BigInt(promptTokens) * this.inputPricePerToken;
    let book: ChannelBook;
    try {
      book = await this.admit(msg.channel);
    } catch (e) {
      if (e instanceof Refused) return s.end(`channel rejected: ${e.message}`);
      return s.end("channel rejected: could not read the channel on-chain", e);
    }
    // The connection closed while the channel was being read.
    if (s.abort.signal.aborted) return;
    const proved = await this.proves(ws, s, book.state.commitmentKey);
    // Gone meanwhile: a session that is over must never take the channel.
    if (s.abort.signal.aborted) return;
    if (!proved) return s.end("channel rejected: this connection did not prove it holds the channel's voucher key");
    // No await from here to `live.set`, so two connections can never both get the channel.
    if (book.closing) return s.end("channel rejected: channel is closing");
    if (this.live.has(msg.channel)) return s.end("channel already in use");
    this.live.set(msg.channel, s);
    s.book = book;
    if (this.unsaved.size > 0 && !this.save()) return s.end("the provider cannot save vouchers right now, try again later");
    try {
      this.catchUp(book);
    } catch (e) {
      return s.end("the provider cannot read its vouchers right now, try again later", e);
    }
    const best = book.best?.amount ?? 0n;
    // What was already withdrawn is paid, even if the voucher that did it is lost. A voucher at or below it pays nothing.
    s.paid = best > book.state.withdrawn ? best : book.state.withdrawn;
    s.owed = s.paid + book.unpaid;
    // Pepe resends its best voucher on every request. It settles what an earlier connection left
    // unpaid, and gives the provider its money back if the provider lost its own copy.
    if (msg.resume && BigInt(msg.resume.amount) > s.paid) {
      const resume = BigInt(msg.resume.amount);
      if (resume > s.owed) s.owed = resume;
      const err = this.storeVoucher(s, resume, msg.resume.sig);
      if (err) return s.end(err);
    }
    // The credit window belongs to the channel, not to the request: without this, an agent
    // could take 32 free tokens per request, forever.
    const credit = BigInt(CREDIT_TOKENS) * this.pricePerToken;
    const carried = s.owed - s.paid;

    const affordable = Number((book.state.deposited - s.owed - inputCost) / this.pricePerToken);
    const maxTokens = Math.min(msg.maxTokens, affordable);
    const empty = () => s.end("channel has no balance left; top it up");
    // With an old debt, the channel may still hold enough to pay that. Pepe's own count then shows it needs a top-up.
    const debtOnly = maxTokens < 1;
    if (debtOnly && (carried <= 0n || s.owed > book.state.deposited)) return empty();
    // A model started after the provider is picked up here, so "ready" names the one that answers.
    await this.llm.refresh?.();
    if (s.abort.signal.aborted) return;
    const ready: Extract<ProviderMsg, { type: "ready" }> = { type: "ready", pricePerToken: this.pricePerToken.toString(), creditTokens: CREDIT_TOKENS, model: this.llm.name, paid: s.paid.toString() };
    // Pepe pays it with the first voucher of this answer.
    if (carried > 0n) ready.unpaid = carried.toString();
    // Sent only when the prompt is charged, so a provider with free input speaks exactly as before.
    send(ws, this.inputPricePerToken > 0n ? { ...ready, inputTokens: debtOnly ? 0 : promptTokens, inputPricePerToken: this.inputPricePerToken.toString() } : ready);

    let answer = "";
    let streamed = 0;
    // admit() has just read the channel: the first window of credit needs no other look.
    let checkedUpTo = CREDIT_TOKENS;
    let full = false;
    const finish = (outputTokens: number, why: Finish = "stop") => {
      send(ws, { type: "done", outputTokens, owed: s.owed.toString(), finish: why });
      // One socket serves one answer. Pepe hangs up after "done"; a client that keeps the socket
      // (and the channel) has as long as a voucher takes to send its last one.
      setTimeout(() => {
        if (ws.readyState === ws.OPEN) hangUp(ws);
      }, this.afterDoneMs).unref();
    };
    // The prompt is paid before the model sees it, so an agent cannot hang up after "ready" and
    // get the prompt read for free. A debt that fills the whole credit window is paid first too.
    // A "tokens" message with no text asks for it.
    if (inputCost > 0n || carried >= credit || debtOnly) {
      s.inputUnpaid = debtOnly ? 0n : inputCost;
      s.owed += s.inputUnpaid;
      send(ws, { type: "tokens", text: "", tokens: 0, owed: s.owed.toString() });
      if (!(await this.paidUntil(s, () => s.paid >= s.owed))) {
        // The model never ran, so nothing is left owed for the prompt.
        s.owed -= s.inputUnpaid;
        s.inputUnpaid = 0n;
        this.setUnpaid(s);
        this.save(s.channel);
        if (s.abort.signal.aborted) return;
        const old = s.owed - s.paid;
        if (old >= credit) return s.end(`${old / this.pricePerToken} tokens are still unpaid on this channel`);
        return s.end(debtOnly ? "channel has no balance left; top it up" : "payment stopped: the prompt was not paid within 5 s");
      }
      if (debtOnly) return empty();
    }
    try {
      const result = await this.llm.stream(
        msg.prompt,
        maxTokens,
        async ({ text }) => {
          if (s.abort.signal.aborted) return;
          answer += text;
          const tokens = estimateTokens(answer) - streamed;
          if (streamed + tokens > maxTokens) {
            full = true;
            s.abort.abort();
            return;
          }
          const cost = BigInt(tokens) * this.pricePerToken;
          // Hold this batch back while it would put more than CREDIT_TOKENS on credit. A single
          // batch bigger than the whole window is still sent once everything else is paid.
          // If that is the first one, held back by an old debt, Pepe has seen nothing to sign for: ask for the debt.
          if (streamed === 0 && s.owed > s.paid && s.owed - s.paid + cost > credit) send(ws, { type: "tokens", text: "", tokens: 0, owed: s.owed.toString() });
          if (!(await this.paidUntil(s, () => s.owed <= s.paid || s.owed - s.paid + cost <= credit))) {
            if (!s.abort.signal.aborted) s.end("payment stopped: no voucher within 5 s");
            return;
          }
          // Before each new window of credit, look at the channel again: Pepe may have started a
          // close the watcher has not seen yet, and vouchers on a closing channel may pay nothing.
          if (streamed + tokens > checkedUpTo) {
            if (await this.closedNow(s)) return;
            checkedUpTo = streamed + CREDIT_TOKENS;
          }
          // Pepe is hanging up: this text would never arrive, so it must not count as debt.
          if (ws.readyState !== ws.OPEN) return s.abort.abort();
          streamed += tokens;
          s.owed += cost;
          this.setUnpaid(s);
          send(ws, { type: "tokens", text, tokens, owed: s.owed.toString() });
        },
        s.abort.signal,
      );
      if (full) finish(streamed, "length");
      else if (!s.abort.signal.aborted) finish(result.outputTokens, result.finish);
    } catch (e) {
      // Reaching the paid maximum aborts the model's stream, which some clients report as an error.
      if (full) finish(streamed, "length");
      else if (!s.abort.signal.aborted) s.end("generation failed", e);
    } finally {
      this.save(s.channel);
    }
  }

  /**
   * Cashes out on-chain with the best voucher. A close ends the channel, so its answer stops
   * first and the voucher used is the last one. A settle leaves the channel open.
   */
  async close(channel: string, method: "close" | "settle" = "close"): Promise<TxResult> {
    const book = this.books.get(channel);
    if (book) this.takeSaved(book);
    if (!book?.best) throw new Error("no voucher for this channel");
    // A second close would be a transaction that pays nothing and costs a fee.
    if (method === "close" && (await this.read(channel)).balance === 0n) {
      this.markClosing(channel);
      throw new Error("this channel is already closed: there is nothing left to cash");
    }
    const wasClosing = book.closing;
    if (method === "close") this.markClosing(channel);
    try {
      // Again: a close has just ended this process's answer, if there was one, so the saved voucher can be taken.
      this.takeSaved(book);
      const tx = await settleWith(this.sb, method, book.best);
      // A settle leaves the channel open (the contract only pays out). If the check that follows
      // fails, nothing is decided here: the watcher's next pass and the check before each credit
      // window still look, and the latter stops a live answer when it cannot.
      if (method === "settle" && (await this.closing(channel).catch(() => false))) this.markClosing(channel);
      return tx;
    } catch (e) {
      // Nothing changed on-chain: the channel may be served again.
      if (method === "close" && !wasClosing) book.closing = false;
      throw e;
    }
  }

  /**
   * One pass of the watcher over the channels it holds vouchers for or is serving.
   * A close (or an empty channel) ends the live answer at once. After Pepe's
   * close_start, the best voucher is cashed. One fee account sends one transaction
   * per ledger, so with many closes at once the order matters: channels still inside
   * their refund wait first, then the largest amounts, with a new look at every channel
   * before each transaction.
   */
  async check(): Promise<void> {
    if (this.unsaved.size > 0) this.save();
    // One transaction, then a new look: a bigger close may have started while the last one was cashed.
    // One try per channel and pass, so a close that always fails cannot hold up the others.
    const tried = new Set<ChannelBook>();
    for (;;) {
      const [d] = await this.due(tried);
      if (!d) return;
      tried.add(d.b);
      d.b.cashing = true;
      try {
        const tx = await settleWith(this.sb, "close", d.best);
        this.events.onCashed?.(d.b.state.channel, d.best.amount - d.state.withdrawn, tx);
      } catch {
        /* refused, or a transient RPC error: try again next pass */
      } finally {
        d.b.cashing = false;
      }
    }
  }

  /** Reads every channel the watcher looks after. Returns the ones to cash now, but not those in `tried`, in order. */
  private async due(tried: ReadonlySet<ChannelBook>): Promise<{ b: ChannelBook; best: Voucher; state: ChannelState }[]> {
    const books = [...this.books.values()].filter((b) => !tried.has(b) && !b.cashing && (b.emptyReads ?? 0) < EMPTY_READS && (b.best || this.live.has(b.state.channel)));
    const due: { b: ChannelBook; best: Voucher; state: ChannelState }[] = [];
    const look = async (b: ChannelBook) => {
      const channel = b.state.channel;
      try {
        const state = await this.read(channel);
        // Loaded from disk with only its id: from now on it also says what was deposited. `admit` reads it again before serving.
        if (b.state.deposited === undefined) b.state = state;
        b.emptyReads = state.balance === 0n ? (b.emptyReads ?? 0) + 1 : 0;
        // One "balance 0" can be a wrong answer: it ends the live answer, but only a second one closes the channel for good.
        if (state.closeEffectiveAt !== undefined || b.emptyReads >= EMPTY_READS) this.markClosing(channel);
        else if (state.balance === 0n) this.live.get(channel)?.end("channel is closing");
        this.takeSaved(b);
        if (b.best && shouldCash(state, b.best)) due.push({ b, best: b.best, state });
      } catch {
        /* channel gone or a transient RPC error: try again next pass */
      }
    };
    for (let i = 0; i < books.length; i += READS_AT_ONCE) await Promise.all(books.slice(i, i + READS_AT_ONCE).map(look));
    // Only the order depends on it: with no answer, the largest goes first.
    const ledger = due.length > 1 ? await this.sb.server.getLatestLedger().then((l) => l.sequence, () => 0) : 0;
    const late = (d: (typeof due)[number]) => (d.state.closeEffectiveAt! > ledger ? 0 : 1);
    const pays = (d: (typeof due)[number]) => d.best.amount - d.state.withdrawn;
    return due.filter((d) => !d.b.cashing).sort((x, y) => late(x) - late(y) || (pays(y) > pays(x) ? 1 : pays(y) < pays(x) ? -1 : 0));
  }

  /**
   * Watches every channel this provider holds a voucher for or is serving (see
   * `check`). When Pepe starts a close (close_start), the provider is sure to be paid
   * during the refund waiting period; this cashes its best voucher automatically.
   * Returns a function that stops it.
   */
  watch(intervalMs = 5_000): () => void {
    let busy = false;
    const id = setInterval(() => {
      // A slow pass (RPC, cashing) never overlaps the next one.
      if (busy) return;
      busy = true;
      void this.check()
        .catch(() => {})
        .finally(() => {
          busy = false;
        });
    }, intervalMs);
    return () => clearInterval(id);
  }

  /** Takes over a higher voucher that another process on the same file saved for the channel. Never during an answer: a live one has its own count. */
  private catchUp(book: ChannelBook): void {
    const { channel } = book.state;
    const v = readJson<Record<string, SavedVoucher>>(this.file)?.[channel];
    if (!v || BigInt(v.amount) <= (book.best?.amount ?? 0n)) return;
    book.best = { channel, amount: BigInt(v.amount), sig: v.sig };
    book.unpaid = BigInt(v.unpaid ?? 0);
  }

  /**
   * Before cashing: a close is final, so another process's higher voucher must not be missed. A live
   * answer has its own count, and a file that cannot be read must not stop the cashing.
   */
  private takeSaved(book: ChannelBook): void {
    if (!book.closing && this.live.has(book.state.channel)) return;
    try {
      this.catchUp(book);
    } catch {
      /* unreadable: cash with the voucher in memory */
    }
  }

  private load(): void {
    for (const [channel, v] of Object.entries(readJson<Record<string, SavedVoucher>>(this.file) ?? {})) {
      this.books.set(channel, {
        state: { channel } as ChannelState,
        best: v.sig ? { channel, amount: BigInt(v.amount), sig: v.sig } : undefined,
        unpaid: BigInt(v.unpaid ?? 0),
      });
    }
  }

  /**
   * Writes the channels that changed (`channel`, and any an earlier failed write left behind) into the
   * file, and leaves the others as they are: another process may share it. For a channel both know, the
   * higher voucher stays. Returns false if the disk refused; the change is then tried again with the next one.
   */
  private save(channel?: string): boolean {
    if (channel) this.unsaved.add(channel);
    try {
      updateJson(this.file, (raw) => {
        const out = { ...(raw as Record<string, SavedVoucher> | undefined) };
        for (const c of this.unsaved) {
          const b = this.books.get(c);
          const amount = b?.best?.amount ?? 0n;
          if (!b || BigInt(out[c]?.amount ?? 0) > amount) continue;
          if (b.best || b.unpaid) out[c] = { amount: amount.toString(), sig: b.best?.sig ?? "", unpaid: b.unpaid.toString() };
          else delete out[c];
        }
        return out;
      });
      this.unsaved.clear();
      return true;
    } catch (e) {
      console.error(`provider: could not save the vouchers (they are kept in memory): ${(e as Error).message}`);
      return false;
    }
  }
}

/** Closes the socket, and cuts it off if the peer does not answer: a client that vanished must not keep its channel. */
function hangUp(ws: WebSocket): void {
  ws.close();
  setTimeout(() => ws.terminate(), CLOSE_MS).unref();
}
