/**
 * The AI provider: streams tokens to Pepe and requires a signed voucher for
 * every batch. Vouchers are verified locally (ed25519 over the commitment
 * bytes), so payment adds microseconds per token, not a blockchain round trip.
 * Only the best voucher is kept; the provider closes the channel with it
 * on-chain whenever it wants to cash out.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { join } from "node:path";
import type { WebSocket } from "ws";
import { dataDir, type Deployment } from "../lib/config.ts";
import { Soroban, type TxResult } from "../lib/soroban.ts";
import { readChannel, settleWith, verifyVoucher, type ChannelState, type Voucher } from "../lib/channel.ts";
import { estimateTokens, type Llm } from "../lib/llm.ts";
import { LIST_PRICE, parseAgentMsg, send, type AgentMsg, type Finish } from "../lib/protocol.ts";
import { readJson, writeJson } from "../lib/json-file.ts";

export const PRICE_PER_TOKEN = LIST_PRICE;
/** Tokens the provider will stream ahead of payment. Bounds its risk to 32 tokens. */
export const CREDIT_TOKENS = 32;
/** Ledgers the provider needs to see a close and cash its voucher (about 5 s each; the watcher polls every 5 s). */
export const MIN_REFUND_WAIT = 6;
const VOUCHER_TIMEOUT_MS = 5_000;

interface ChannelBook {
  state: ChannelState;
  best?: Voucher;
  /** Delivered on this channel and never paid. */
  unpaid: bigint;
  cashing?: boolean;
  /** Nothing left on-chain: the watcher can ignore it. */
  empty?: boolean;
}

/** One connection being served. Amounts are cumulative for the channel. */
interface Session {
  channel: string;
  book?: ChannelBook;
  paid: bigint;
  owed: bigint;
  /** Left unpaid by earlier connections on the same channel. */
  carried: bigint;
  abort: AbortController;
  paymentArrived?: () => void;
}

interface SavedVoucher {
  amount: string;
  sig: string;
  unpaid?: string;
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

export interface ProviderEvents {
  onVoucher?(v: Voucher, tokens: number): void;
  onReject?(channel: string, reason: string): void;
  /** The watcher saw Pepe start a close and cashed the best voucher in time. */
  onCashed?(channel: string, amount: bigint, tx: TxResult): void;
}

export class Provider {
  readonly sb: Soroban;
  private readonly books = new Map<string, ChannelBook>();
  private readonly inUse = new Set<string>();
  private readonly file: string;

  constructor(
    readonly dep: Deployment,
    readonly keypair: Keypair,
    readonly events: ProviderEvents,
    readonly llm: Llm,
    /** How to read a channel; replaced in tests. */
    private readonly read: (channel: string) => Promise<ChannelState> = (c) => readChannel(this.sb, c),
  ) {
    this.sb = new Soroban(dep, keypair);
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
    const state = await this.read(channel);
    // Any contract can claim to pay us. Only the known channel code is sure to honour a voucher.
    if (state.wasmHash !== this.dep.channelWasmHash) throw new Error("not a known channel contract");
    if (state.to !== this.address) throw new Error("channel does not pay this provider");
    if (state.token !== this.dep.usdc) throw new Error("channel is not in USDC");
    if (state.closeEffectiveAt !== undefined) throw new Error("channel is closing");
    if (state.refundWaitingPeriod < MIN_REFUND_WAIT) throw new Error(`refund wait is too short to cash in (needs ${MIN_REFUND_WAIT} ledgers)`);
    const book = this.books.get(channel) ?? { state, unpaid: 0n };
    book.state = state;
    this.books.set(channel, book);
    return book;
  }

  handle(ws: WebSocket): void {
    let session: Session | undefined;
    const fail = (reason: string) => {
      if (session) this.events.onReject?.(session.channel, reason);
      send(ws, { type: "error", reason });
      session?.abort.abort();
      ws.close();
    };
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      session?.abort.abort();
      // Only the connection that holds the channel may release it.
      if (session) this.inUse.delete(session.channel);
    });
    ws.on("message", (raw) => {
      const msg = parseAgentMsg(String(raw));
      if (!msg) return fail("malformed message");
      if (msg.type === "voucher") {
        const err = session?.book ? this.acceptVoucher(session, msg) : "no channel";
        if (err) return fail(err);
        session?.paymentArrived?.();
        return;
      }
      if (session) return fail("unexpected message");
      // Taken before the first await, so two connections can never both get the channel.
      if (this.inUse.has(msg.channel)) return fail("channel already in use");
      this.inUse.add(msg.channel);
      session = { channel: msg.channel, paid: 0n, owed: 0n, carried: 0n, abort: new AbortController() };
      this.serve(ws, session, msg, fail).catch((e: unknown) => fail(`internal error: ${(e as Error).message}`));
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
    const book = s.book!;
    const v: Voucher = { channel: s.channel, amount, sig };
    if (amount > book.state.deposited) return "voucher exceeds the channel deposit";
    if (!verifyVoucher(v, book.state.commitmentKey, this.sb.passphrase)) return "bad voucher signature";
    const newTokens = Number((amount - s.paid) / PRICE_PER_TOKEN);
    s.paid = amount;
    book.best = v;
    book.unpaid = s.carried + (s.owed > amount ? s.owed - amount : 0n);
    this.save();
    this.events.onVoucher?.(v, newTokens);
    return undefined;
  }

  private async serve(ws: WebSocket, s: Session, msg: Extract<AgentMsg, { type: "open" }>, fail: (reason: string) => void): Promise<void> {
    let book: ChannelBook;
    try {
      book = s.book = await this.admit(msg.channel);
    } catch (e) {
      return fail(`channel rejected: ${(e as Error).message}`);
    }
    s.paid = s.owed = book.best?.amount ?? 0n;
    s.carried = book.unpaid;
    // Pepe resends its best voucher on every request. It settles what an earlier connection left
    // unpaid, and gives the provider its money back if the provider lost its own copy.
    if (msg.resume && BigInt(msg.resume.amount) > s.paid) {
      const settled = BigInt(msg.resume.amount) - s.paid;
      s.carried = s.carried > settled ? s.carried - settled : 0n;
      s.owed = BigInt(msg.resume.amount);
      const err = this.storeVoucher(s, s.owed, msg.resume.sig);
      if (err) return fail(err);
    }
    // The credit window belongs to the channel, not to the request: without this, an agent
    // could take 32 free tokens per request, forever.
    const credit = BigInt(CREDIT_TOKENS) * PRICE_PER_TOKEN;
    if (s.carried >= credit) return fail(`${s.carried / PRICE_PER_TOKEN} tokens are still unpaid on this channel`);

    const affordable = Number((book.state.deposited - s.paid) / PRICE_PER_TOKEN);
    const maxTokens = Math.min(msg.maxTokens, affordable);
    if (maxTokens < 1) return fail("channel has no balance left; top it up");
    send(ws, { type: "ready", pricePerToken: PRICE_PER_TOKEN.toString(), creditTokens: CREDIT_TOKENS, model: this.llm.name, paid: s.paid.toString() });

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
    let full = false;
    const finish = (outputTokens: number, why: Finish = "stop") => send(ws, { type: "done", outputTokens, owed: s.owed.toString(), finish: why });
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
          const cost = BigInt(tokens) * PRICE_PER_TOKEN;
          // Hold this batch back while it would put more than CREDIT_TOKENS on credit. A single
          // batch bigger than the whole window is still sent once everything else is paid.
          while (s.owed > s.paid && s.carried + s.owed - s.paid + cost > credit) {
            if (!(await waitForPayment())) {
              if (!s.abort.signal.aborted) fail("payment stopped: no voucher within 5 s");
              return;
            }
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
      else if (!s.abort.signal.aborted) fail(`generation failed: ${(e as Error).message}`);
    } finally {
      this.save();
    }
  }

  /** Cashes out: closes the channel on-chain with the best voucher. */
  async close(channel: string, method: "close" | "settle" = "close"): Promise<TxResult> {
    const v = this.bestVoucher(channel);
    if (!v) throw new Error("no voucher for this channel");
    const tx = await settleWith(this.sb, method, v);
    return tx;
  }

  /**
   * Watches every channel this provider holds a voucher for. When Pepe starts a
   * close (close_start), the provider has the refund waiting period to cash its
   * best voucher; this does it automatically. Returns a function that stops it.
   */
  watch(intervalMs = 5_000): () => void {
    const tick = async () => {
      const books = [...this.books.values()].filter((b) => b.best && !b.cashing && !b.empty);
      if (!books.length) return;
      const { sequence } = await this.sb.server.getLatestLedger();
      for (const b of books) {
        try {
          const state = await this.read(b.state.channel);
          if (state.balance === 0n) b.empty = true;
          if (!shouldCash(state, b.best, sequence)) continue;
          b.cashing = true;
          const tx = await settleWith(this.sb, "close", b.best!);
          this.events.onCashed?.(b.state.channel, b.best!.amount - state.withdrawn, tx);
        } catch {
          /* channel gone or a transient RPC error: try again next tick */
        } finally {
          b.cashing = false;
        }
      }
    };
    const id = setInterval(() => void tick().catch(() => {}), intervalMs);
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
