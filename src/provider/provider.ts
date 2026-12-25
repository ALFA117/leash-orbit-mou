/**
 * The AI provider: streams tokens to Pepe and requires a signed voucher for
 * every batch. Vouchers are verified locally (ed25519 over the commitment
 * bytes), so payment adds microseconds per token, not a blockchain round trip.
 * Only the best voucher is kept; the provider closes the channel with it
 * on-chain whenever it wants to cash out.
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
import { join } from "node:path";
import type { WebSocket } from "ws";
import { dataDir, type Deployment } from "../lib/config.ts";
import { Soroban, SorobanError, type SorobanOptions, type TxResult } from "../lib/soroban.ts";
import { readChannel, settleWith, verifyVoucher, type ChannelState, type Voucher } from "../lib/channel.ts";
import { estimateTokens, type Llm } from "../lib/llm.ts";
import { LIST_PRICE, parseAgentMsg, send, type AgentMsg, type Finish, type ProviderMsg } from "../lib/protocol.ts";
import { DEFAULT_MAX_INPUT_TOKENS, inputTokens } from "../lib/price.ts";
import { readJson, writeJson } from "../lib/json-file.ts";

/** Tokens the provider will stream ahead of payment. Bounds its risk to 32 tokens. */
export const CREDIT_TOKENS = 32;
/** Ledgers the provider needs to see a close and cash its voucher (about 5 s each; the watcher polls every 5 s). */
export const MIN_REFUND_WAIT = 6;
const VOUCHER_TIMEOUT_MS = 5_000;
/** How long a refused channel (unknown, not ours, closing) is answered from memory instead of the RPC. */
export const REFUSED_TTL_MS = 30_000;
const MAX_REFUSED = 10_000;

interface ChannelBook {
  state: ChannelState;
  best?: Voucher;
  /** Delivered on this channel and never paid. */
  unpaid: bigint;
  cashing?: boolean;
  /** Nothing left on-chain: the watcher can ignore it. */
  empty?: boolean;
  /** A close has started, or the provider cashed out: nothing more is served or accepted on it. */
  closing?: boolean;
}

/** One connection being served. Amounts are cumulative for the channel. */
interface Session {
  channel: string;
  book?: ChannelBook;
  paid: bigint;
  owed: bigint;
  /** Left unpaid by earlier connections on the same channel. */
  carried: bigint;
  /** The prompt's price, billed in `owed` and not yet covered by a voucher. */
  inputUnpaid: bigint;
  abort: AbortController;
  paymentArrived?: () => void;
  /** Ends the connection, telling Pepe why. */
  end: (reason: string) => void;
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
 * The provider's protection when Pepe closes a channel alone: during the refund
 * waiting period, cash the best voucher if it pays more than what was already
 * withdrawn. After the waiting period Pepe can refund everything, so it is too late.
 */
export function shouldCash(
  state: Pick<ChannelState, "withdrawn" | "closeEffectiveAt">,
  best: Pick<Voucher, "amount"> | undefined,
  ledger: number,
): boolean {
  return !!best && state.closeEffectiveAt !== undefined && ledger < state.closeEffectiveAt && best.amount > state.withdrawn;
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
  private readonly afterDoneMs: number;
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

  channels(): { channel: string; paid: string; deposited: string }[] {
    return [...this.books.values()].map((b) => ({
      channel: b.state.channel,
      paid: (b.best?.amount ?? 0n).toString(),
      deposited: (b.state.deposited ?? 0n).toString(),
    }));
  }

  /** Checks the channel on-chain before serving: our channel code, paying this provider, in USDC, still open. */
  private async admit(channel: string): Promise<ChannelBook> {
    const remembered = this.refused.get(channel);
    if (remembered && remembered.until > Date.now()) throw new Error(remembered.reason);
    if (this.books.get(channel)?.closing) throw new Error("channel is closing");
    const state = await this.readKnown(channel);
    const why = this.refusal(state);
    if (why) {
      this.refuse(channel, why);
      throw new Error(why);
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
          throw new Error("not a known channel contract");
        }
        if (!isMissing(e)) throw e; // no answer from the RPC: nothing to remember
        if (attempt === 2) {
          this.refuse(channel, "unknown channel");
          throw new Error("unknown channel");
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
    const end = (reason: string) => {
      if (ended) return;
      ended = true;
      if (session) this.events.onReject?.(session.channel, reason);
      send(ws, { type: "error", reason });
      session?.abort.abort();
      ws.close();
    };
    ws.on("error", () => {
      // A protocol error (such as a message over the size limit, code 1009) has already sent its
      // close code: give it a moment to reach the agent, then drop the socket either way.
      if (ws.readyState === ws.CLOSING) setTimeout(() => ws.terminate(), 1_000).unref();
      else ws.terminate();
    });
    ws.on("close", () => {
      session?.abort.abort();
      // Only the connection that holds the channel may release it.
      if (session && this.live.get(session.channel) === session) this.live.delete(session.channel);
    });
    ws.on("message", (raw) => {
      const msg = parseAgentMsg(String(raw));
      if (!msg) return end("malformed message");
      if (msg.type === "voucher") {
        const err = session?.book ? this.acceptVoucher(session, msg) : "no channel";
        if (err) return end(err);
        session?.paymentArrived?.();
        return;
      }
      if (session) return end("unexpected message");
      // Only a contract address can be a channel: anything else never reaches the RPC.
      if (!StrKey.isValidContract(msg.channel)) return end("channel rejected: not a contract address");
      if (this.books.get(msg.channel)?.closing) return end("channel rejected: channel is closing");
      // Taken before the first await, so two connections can never both get the channel.
      if (this.live.has(msg.channel)) return end("channel already in use");
      session = { channel: msg.channel, paid: 0n, owed: 0n, carried: 0n, inputUnpaid: 0n, abort: new AbortController(), end };
      this.live.set(msg.channel, session);
      this.serve(ws, session, msg).catch((e: unknown) => end(`internal error: ${(e as Error).message}`));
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
    book.unpaid = s.carried + (s.owed > amount ? s.owed - amount : 0n);
    this.save();
    this.events.onVoucher?.(v, newTokens);
    return undefined;
  }

  /** Reads the channel again before more credit. Ends the session and returns true if a close has started. */
  private async closedNow(s: Session): Promise<boolean> {
    let closing: boolean;
    try {
      closing = await this.closing(s.channel);
    } catch (e) {
      // No credit without a fresh look at the channel.
      s.end(`could not check the channel on-chain: ${(e as Error).message}`);
      return true;
    }
    if (closing) this.markClosing(s.channel);
    return closing || s.abort.signal.aborted;
  }

  private async serve(ws: WebSocket, s: Session, msg: Extract<AgentMsg, { type: "open" }>): Promise<void> {
    // Before anything costs the provider: no channel read, no model, no voucher asked.
    const promptTokens = inputTokens(msg.prompt);
    if (promptTokens > this.maxInputTokens) {
      return s.end(`prompt too long: ${promptTokens} input tokens, this provider takes at most ${this.maxInputTokens}`);
    }
    const inputCost = BigInt(promptTokens) * this.inputPricePerToken;
    let book: ChannelBook;
    try {
      book = s.book = await this.admit(msg.channel);
    } catch (e) {
      return s.end(`channel rejected: ${(e as Error).message}`);
    }
    // The connection closed, or a close was seen, while the channel was being read.
    if (s.abort.signal.aborted) return;
    s.paid = s.owed = book.best?.amount ?? 0n;
    s.carried = book.unpaid;
    // Pepe resends its best voucher on every request. It settles what an earlier connection left
    // unpaid, and gives the provider its money back if the provider lost its own copy.
    if (msg.resume && BigInt(msg.resume.amount) > s.paid) {
      const settled = BigInt(msg.resume.amount) - s.paid;
      s.carried = s.carried > settled ? s.carried - settled : 0n;
      s.owed = BigInt(msg.resume.amount);
      const err = this.storeVoucher(s, s.owed, msg.resume.sig);
      if (err) return s.end(err);
    }
    // The credit window belongs to the channel, not to the request: without this, an agent
    // could take 32 free tokens per request, forever.
    const credit = BigInt(CREDIT_TOKENS) * this.pricePerToken;
    if (s.carried >= credit) return s.end(`${s.carried / this.pricePerToken} tokens are still unpaid on this channel`);

    const affordable = Number((book.state.deposited - s.paid - inputCost) / this.pricePerToken);
    const maxTokens = Math.min(msg.maxTokens, affordable);
    if (maxTokens < 1) return s.end("channel has no balance left; top it up");
    // A model started after the provider is picked up here, so "ready" names the one that answers.
    await this.llm.refresh?.();
    const ready: ProviderMsg = { type: "ready", pricePerToken: this.pricePerToken.toString(), creditTokens: CREDIT_TOKENS, model: this.llm.name, paid: s.paid.toString() };
    // Sent only when the prompt is charged, so a provider with free input speaks exactly as before.
    send(ws, this.inputPricePerToken > 0n ? { ...ready, inputTokens: promptTokens, inputPricePerToken: this.inputPricePerToken.toString() } : ready);

    const waitForPayment = () =>
      new Promise<boolean>((resolve) => {
        const done = (ok: boolean) => {
          clearTimeout(t);
          s.paymentArrived = undefined;
          resolve(ok);
        };
        const t = setTimeout(() => done(false), VOUCHER_TIMEOUT_MS);
        s.paymentArrived = () => done(true);
        s.abort.signal.addEventListener("abort", () => done(false), { once: true });
      });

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
        if (ws.readyState === ws.OPEN) ws.close();
      }, this.afterDoneMs).unref();
    };
    // The prompt is paid before the model sees it, so an agent cannot hang up after "ready" and
    // get the prompt read for free. A "tokens" message with no text asks for it.
    if (inputCost > 0n) {
      s.owed += inputCost;
      s.inputUnpaid = inputCost;
      send(ws, { type: "tokens", text: "", tokens: 0, owed: s.owed.toString() });
      while (s.paid < s.owed) {
        if (!(await waitForPayment())) {
          // The model never ran, so nothing is left owed for the prompt.
          s.owed = s.paid;
          s.inputUnpaid = 0n;
          book.unpaid = s.carried;
          this.save();
          if (!s.abort.signal.aborted) s.end("payment stopped: the prompt was not paid within 5 s");
          return;
        }
      }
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
          while (s.owed > s.paid && s.carried + s.owed - s.paid + cost > credit) {
            if (!(await waitForPayment())) {
              if (!s.abort.signal.aborted) s.end("payment stopped: no voucher within 5 s");
              return;
            }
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
          book.unpaid = s.carried + s.owed - s.paid;
          send(ws, { type: "tokens", text, tokens, owed: s.owed.toString() });
        },
        s.abort.signal,
      );
      if (full) finish(streamed, "length");
      else if (!s.abort.signal.aborted) finish(result.outputTokens, result.finish);
    } catch (e) {
      // Reaching the paid maximum aborts the model's stream, which some clients report as an error.
      if (full) finish(streamed, "length");
      else if (!s.abort.signal.aborted) s.end(`generation failed: ${(e as Error).message}`);
    } finally {
      this.save();
    }
  }

  /**
   * Cashes out on-chain with the best voucher. A close ends the channel, so its answer stops
   * first and the voucher used is the last one. A settle leaves the channel open.
   */
  async close(channel: string, method: "close" | "settle" = "close"): Promise<TxResult> {
    const book = this.books.get(channel);
    if (!book?.best) throw new Error("no voucher for this channel");
    const wasClosing = book.closing;
    if (method === "close") this.markClosing(channel);
    try {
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
   * A close (or an empty channel) ends the live answer at once. During the refund
   * waiting period after Pepe's close_start, the best voucher is cashed.
   */
  async check(): Promise<void> {
    const books = [...this.books.values()].filter((b) => !b.cashing && !b.empty && (b.best || this.live.has(b.state.channel)));
    let ledger: number | undefined;
    for (const b of books) {
      const channel = b.state.channel;
      try {
        const state = await this.read(channel);
        if (state.balance === 0n) b.empty = true;
        if (isClosing(state)) this.markClosing(channel);
        if (!b.best || state.closeEffectiveAt === undefined) continue;
        ledger ??= (await this.sb.server.getLatestLedger()).sequence;
        if (!shouldCash(state, b.best, ledger)) continue;
        b.cashing = true;
        const tx = await settleWith(this.sb, "close", b.best);
        this.events.onCashed?.(channel, b.best.amount - state.withdrawn, tx);
      } catch {
        /* channel gone or a transient RPC error: try again next pass */
      } finally {
        b.cashing = false;
      }
    }
  }

  /**
   * Watches every channel this provider holds a voucher for or is serving (see
   * `check`). When Pepe starts a close (close_start), the provider has the refund
   * waiting period to cash its best voucher; this does it automatically.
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

  private load(): void {
    for (const [channel, v] of Object.entries(readJson<Record<string, SavedVoucher>>(this.file) ?? {})) {
      this.books.set(channel, {
        state: { channel } as ChannelState,
        best: v.sig ? { channel, amount: BigInt(v.amount), sig: v.sig } : undefined,
        unpaid: BigInt(v.unpaid ?? 0),
      });
    }
  }

  private save(): void {
    const out: Record<string, SavedVoucher> = {};
    for (const [channel, b] of this.books) {
      if (b.best || b.unpaid) out[channel] = { amount: (b.best?.amount ?? 0n).toString(), sig: b.best?.sig ?? "", unpaid: b.unpaid.toString() };
    }
    writeJson(this.file, out);
  }
}
