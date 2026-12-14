/**
 * The AI provider: streams tokens to Pepe and requires a signed voucher for
 * every batch. Vouchers are verified locally (ed25519 over the commitment
 * bytes), so payment adds microseconds per token, not a blockchain round trip.
 * Only the best voucher is kept; the provider closes the channel with it
 * on-chain whenever it wants to cash out.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { WebSocket } from "ws";
import { dataDir, type Deployment } from "../lib/config.ts";
import { Soroban, type TxResult } from "../lib/soroban.ts";
import { readChannel, settleWith, verifyVoucher, type ChannelState, type Voucher } from "../lib/channel.ts";
import { estimateTokens, pickLlm, type Llm } from "../lib/llm.ts";
import { send, type AgentMsg } from "../lib/protocol.ts";

/** 0.0001 USDC per output token (USDC has 7 decimals). */
export const PRICE_PER_TOKEN = 1_000n;
/** Tokens the provider will stream ahead of payment. Bounds its risk to 32 tokens. */
export const CREDIT_TOKENS = 32;
const VOUCHER_TIMEOUT_MS = 5_000;

interface ChannelBook {
  state: ChannelState;
  best?: Voucher;
  busy: boolean;
  cashing?: boolean;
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
  readonly llm: Llm;
  private readonly books = new Map<string, ChannelBook>();
  private readonly file: string;

  constructor(
    readonly dep: Deployment,
    readonly keypair: Keypair,
    readonly events: ProviderEvents = {},
    llm?: Llm,
  ) {
    this.sb = new Soroban(dep, keypair);
    // One voucher book per provider; the first keeps its original file name.
    this.file = join(dataDir(), keypair.publicKey() === dep.provider ? "provider-vouchers.json" : `provider-vouchers-${keypair.publicKey().slice(0, 8)}.json`);
    this.llm = llm ?? pickLlm();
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
      deposited: b.state.deposited.toString(),
    }));
  }

  /** Checks the channel on-chain before serving: it must pay this provider, in USDC, and still be open. */
  private async admit(channel: string): Promise<ChannelBook> {
    const state = await readChannel(this.sb, channel);
    if (state.to !== this.address) throw new Error("channel does not pay this provider");
    if (state.token !== this.dep.usdc) throw new Error("channel is not in USDC");
    if (state.closeEffectiveAt !== undefined) throw new Error("channel is closing");
    const book = this.books.get(channel) ?? { state, busy: false };
    book.state = state;
    this.books.set(channel, book);
    return book;
  }

  handle(ws: WebSocket): void {
    let book: ChannelBook | undefined;
    let paid = 0n;
    let owed = 0n;
    let waiter: ((ok: boolean) => void) | undefined;
    const abort = new AbortController();

    const fail = (reason: string) => {
      if (book) this.events.onReject?.(book.state.channel, reason);
      send(ws, { type: "error", reason });
      abort.abort();
      ws.close();
    };

    const acceptVoucher = (amount: bigint, sig: string): string | undefined => {
      if (!book) return "no channel";
      const v: Voucher = { channel: book.state.channel, amount, sig };
      if (amount <= paid) return `voucher ${amount} does not increase on ${paid}`;
      if (amount > owed) return `voucher ${amount} exceeds what is owed (${owed})`;
      if (amount > book.state.deposited) return "voucher exceeds the channel deposit";
      if (!verifyVoucher(v, book.state.commitmentKey, this.sb.passphrase)) return "bad voucher signature";
      const newTokens = Number((amount - paid) / PRICE_PER_TOKEN);
      paid = amount;
      book.best = v;
      this.save();
      this.events.onVoucher?.(v, newTokens);
      return undefined;
    };

    const waitForPayment = () =>
      new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), VOUCHER_TIMEOUT_MS);
        waiter = (ok) => {
          clearTimeout(t);
          resolve(ok);
        };
      });

    ws.on("close", () => {
      abort.abort();
      if (book) book.busy = false;
    });

    ws.on("message", async (raw) => {
      let msg: AgentMsg;
      try {
        msg = JSON.parse(String(raw)) as AgentMsg;
      } catch {
        return fail("malformed message");
      }

      if (msg.type === "voucher") {
        const err = acceptVoucher(BigInt(msg.amount), msg.sig);
        if (err) return fail(err);
        waiter?.(true);
        return;
      }

      if (msg.type !== "open" || book) return fail("unexpected message");
      try {
        book = await this.admit(msg.channel);
      } catch (e) {
        return fail(`channel rejected: ${(e as Error).message}`);
      }
      if (book.busy) return fail("channel already in use");
      book.busy = true;
      paid = book.best?.amount ?? 0n;
      owed = paid;
      const affordable = Number((book.state.deposited - paid) / PRICE_PER_TOKEN);
      const maxTokens = Math.min(msg.maxTokens, affordable);
      if (maxTokens < 1) return fail("channel has no balance left; top it up");

      send(ws, { type: "ready", pricePerToken: PRICE_PER_TOKEN.toString(), creditTokens: CREDIT_TOKENS, model: this.llm.name, paid: paid.toString() });

      let streamed = 0;
      try {
        const result = await this.llm.stream(
          msg.prompt,
          maxTokens,
          async ({ text }) => {
            const tokens = estimateTokens(text);
            if (streamed + tokens > maxTokens) {
              abort.abort();
              return;
            }
            streamed += tokens;
            owed += BigInt(tokens) * PRICE_PER_TOKEN;
            send(ws, { type: "tokens", text, tokens, owed: owed.toString() });
            // Stop generating while more than CREDIT_TOKENS are unpaid.
            while (owed - paid > BigInt(CREDIT_TOKENS) * PRICE_PER_TOKEN) {
              if (!(await waitForPayment())) {
                fail("payment stopped: no voucher within 5 s");
                return;
              }
            }
          },
          abort.signal,
        );
        if (abort.signal.aborted && ws.readyState !== ws.OPEN) return;
        send(ws, { type: "done", outputTokens: result.outputTokens, owed: owed.toString() });
      } catch (e) {
        if (!abort.signal.aborted) fail(`generation failed: ${(e as Error).message}`);
      }
    });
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
      const books = [...this.books.values()].filter((b) => b.best && !b.cashing);
      if (!books.length) return;
      const { sequence } = await this.sb.server.getLatestLedger();
      for (const b of books) {
        try {
          const state = await readChannel(this.sb, b.state.channel);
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
    if (!existsSync(this.file)) return;
    const raw = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, { amount: string; sig: string }>;
    for (const [channel, v] of Object.entries(raw)) {
      this.books.set(channel, {
        state: { channel } as ChannelState,
        best: { channel, amount: BigInt(v.amount), sig: v.sig },
        busy: false,
      });
    }
  }

  private save(): void {
    mkdirSync(dataDir(), { recursive: true });
    const out: Record<string, { amount: string; sig: string }> = {};
    for (const [channel, b] of this.books) if (b.best) out[channel] = { amount: b.best.amount.toString(), sig: b.best.sig };
    writeFileSync(this.file, JSON.stringify(out, null, 2));
  }
}
