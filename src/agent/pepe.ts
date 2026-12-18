/**
 * Pepe, the paying agent. It opens a channel from its smart account (on
 * channel-guard's leash), then pays per token: after each batch of tokens it
 * signs a cumulative voucher for exactly what it received. It refuses to sign
 * for tokens it never got or above its per-request cap.
 */
import { join } from "node:path";
import WebSocket from "ws";
import { dataDir } from "../lib/config.ts";
import type { AgentActors } from "../lib/actors.ts";
import { CommitmentSigner, closeStart, openChannel, readChannel, refund, topUp } from "../lib/channel.ts";
import { Address } from "@stellar/stellar-sdk";
import { estimateTokens } from "../lib/llm.ts";
import { send, type Finish, type Prompt, type ProviderMsg, LIST_PRICE } from "../lib/protocol.ts";
import { readJson, writeJson } from "../lib/json-file.ts";

interface SavedChannel {
  channel: string;
  provider: string;
  commitmentSecretHex: string;
  /** Highest amount Pepe has signed so far. */
  signed: string;
  openTx: string;
}

export interface AskEvents {
  /** Aborting ends the stream. Tokens already on their way are still signed for, so the channel stays usable. */
  signal?: AbortSignal;
  onText?(text: string): void;
  onVoucher?(amount: bigint, tokens: number, signMs: number): void;
}

export interface AskResult {
  text: string;
  tokens: number;
  vouchers: number;
  paid: bigint;
  model: string;
  reportedOutputTokens?: number;
  finish: Finish;
}

/** A cancelled answer still paid for the tokens that arrived; `paid` says how much. */
export class CancelledError extends Error {
  constructor(readonly partial: AskResult) {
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
}

export class Pepe {
  private readonly file = join(dataDir(), "pepe-channels.json");

  /** The most Pepe pays per token (in stroops of USDC). A provider asking more is refused before any token. */
  constructor(
    readonly a: AgentActors,
    readonly maxPricePerToken = LIST_PRICE,
  ) {}

  private loadAll(): Record<string, SavedChannel> {
    return readJson<Record<string, SavedChannel>>(this.file) ?? {};
  }

  private saveOne(c: SavedChannel): void {
    writeJson(this.file, { ...this.loadAll(), [c.provider]: c });
  }

  current(provider = this.a.dep.provider): SavedChannel | undefined {
    return this.loadAll()[provider];
  }

  /**
   * Reuses the open channel to this provider if it still has balance, else opens a new one.
   * With `atLeast`, a channel with less than that left is topped up with `deposit` first, so a
   * long answer is not cut. channel-guard counts top-ups in the same daily budget.
   */
  async ensureChannel(deposit: bigint, provider = this.a.dep.provider, log: (s: string) => void = () => {}, atLeast = 0n): Promise<SavedChannel> {
    const saved = this.current(provider);
    if (saved) {
      const st = await readChannel(this.a.sb, saved.channel).catch((e: unknown) => {
        // Only "this contract does not exist" justifies a new channel. On a network error,
        // opening one would lock a second deposit and forget the first.
        if ((e as { code?: number }).code === 404) return undefined;
        throw new Error(`cannot read Pepe's channel right now: ${(e as Error).message}`);
      });
      if (st && st.closeEffectiveAt === undefined && st.balance > 0n) {
        const left = st.deposited - BigInt(saved.signed);
        if (left > 0n && left >= atLeast) return saved;
        if (atLeast > 0n) {
          try {
            const tx = await topUp(this.a.sb, this.a.agent, saved.channel, deposit);
            log(`topped the channel up with ${Number(deposit) / 1e7} USDC (checked by channel-guard), tx ${tx.hash}`);
          } catch (e) {
            // Refused (budget spent, or frozen): what is already in the channel can still be used.
            if (left <= 0n) throw e;
            log(`no top-up (${(e as Error).message.split("\n")[0]}); ${Number(left) / 1e7} USDC left in the channel`);
          }
          return saved;
        }
      }
    }
    const commitment = CommitmentSigner.random();
    log(`opening a channel with ${provider.slice(0, 6)}… for ${Number(deposit) / 1e7} USDC (checked by channel-guard)`);
    const { channel, tx } = await openChannel(this.a.sb, this.a.agent, {
      provider,
      amount: deposit,
      refundWaitingPeriod: 12,
      commitment,
    });
    const c: SavedChannel = { channel, provider, commitmentSecretHex: commitment.secretHex, signed: "0", openTx: tx.hash };
    this.saveOne(c);
    log(`channel ${channel} open, tx ${tx.hash}`);
    return c;
  }

  /**
   * The provider vanished, or Pepe is done with it: get the money back without
   * the provider's help. Pepe starts the close, the provider gets the refund
   * waiting period to cash Pepe's last voucher (that is the provider's
   * protection), then Pepe takes back everything left. channel-guard allows
   * both calls only on channels it saw Pepe open.
   */
  async reclaim(log: (s: string) => void = () => {}, provider = this.a.dep.provider, pollMs = 4000): Promise<ReclaimResult> {
    const c = this.current(provider);
    if (!c) throw new Error("Pepe has no channel with this provider");
    let st = await readChannel(this.a.sb, c.channel);
    if (st.balance === 0n) throw new Error("this channel is already empty");
    const balanceOf = async () =>
      BigInt((await this.a.sb.read(this.a.dep.usdc, "balance", new Address(this.a.dep.pepeAccount).toScVal())) as bigint);
    const before = await balanceOf();
    const withdrawnBefore = st.withdrawn;

    let closeTx: string | undefined;
    if (st.closeEffectiveAt === undefined) {
      log("starting the close from Pepe's account (checked by channel-guard)");
      closeTx = (await closeStart(this.a.sb, this.a.agent, c.channel)).hash;
      st = await readChannel(this.a.sb, c.channel);
      log(`close started in ${closeTx}; the provider has ${st.refundWaitingPeriod} ledgers to cash Pepe's last voucher`);
    }
    for (;;) {
      const { sequence } = await this.a.sb.server.getLatestLedger();
      st = await readChannel(this.a.sb, c.channel);
      if (st.balance === 0n) {
        log(`the provider cashed its last voucher (${Number(st.withdrawn - withdrawnBefore) / 1e7} USDC) and the close sent the rest to Pepe`);
        break;
      }
      const at = st.closeEffectiveAt!;
      if (sequence >= at) break;
      log(`waiting: ledger ${sequence} of ${at} (${at - sequence} left, about ${(at - sequence) * 5} s)`);
      await new Promise((r) => setTimeout(r, pollMs));
    }
    let refundTx: string | undefined;
    if (st.balance > 0n) {
      log("waiting period over: taking the rest back");
      refundTx = (await refund(this.a.sb, this.a.agent, c.channel)).hash;
    }
    const after = await balanceOf();
    const end = await readChannel(this.a.sb, c.channel);
    const refunded = after - before;
    log(`${Number(refunded) / 1e7} USDC back in Pepe's account${refundTx ? ` (refund ${refundTx})` : ""}`);
    return { channel: c.channel, closeTx, refundTx, refunded, providerTook: end.withdrawn - withdrawnBefore };
  }

  /** Pepe admits it received tokens it has not signed for; the next request pays for them. */
  acknowledge(provider: string, unpaid: bigint): void {
    const c = this.current(provider);
    if (c && unpaid > 0n) this.saveOne({ ...c, signed: (BigInt(c.signed) + unpaid).toString() });
  }

  ask(url: string, c: SavedChannel, prompt: Prompt, maxTokens: number, ev: AskEvents = {}): Promise<AskResult> {
    const signer = new CommitmentSigner(c.commitmentSecretHex);
    const passphrase = this.a.sb.passphrase;
    // Twice maxTokens at the accepted price: Pepe counts tokens from the text, which can run above the model's count.
    const capPerRequest = 2n * BigInt(maxTokens) * this.maxPricePerToken;
    let price = 0n;
    // The file may be newer than `c` if another request finished in between.
    const latest = this.current(c.provider);
    const start = BigInt(latest?.channel === c.channel ? latest.signed : c.signed);
    let signed = start;
    let received = 0;
    let vouchers = 0;
    let text = "";
    let model = "";

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const finish = (reportedOutputTokens?: number, why: Finish = "stop") => {
        ws.close();
        resolve({ text, tokens: received, vouchers, paid: signed - start, model, reportedOutputTokens, finish: why });
      };
      let ended: string | undefined;
      const stop = (reason: string) => {
        ended ??= reason;
        ws.close();
        // Rejects when the socket is really closed. A peer that never answers the close is cut off.
        setTimeout(() => ws.terminate(), 1_000).unref();
      };
      let cancelled = false;
      const hangUp = () => {
        cancelled = true;
        stop("the request was cancelled");
      };
      if (ev.signal?.aborted) return hangUp();
      ev.signal?.addEventListener("abort", hangUp, { once: true });
      ws.on("open", () => {
        const best = start > 0n ? signer.sign(c.channel, start, passphrase) : undefined;
        send(ws, { type: "open", channel: c.channel, prompt, maxTokens, resume: best && { amount: best.amount.toString(), sig: best.sig } });
      });
      ws.on("error", (e) => reject(ended === undefined ? e : new Error(ended)));
      // Without this, a provider that hangs up would leave Pepe waiting forever. No effect after "done".
      ws.on("close", () => {
        ev.signal?.removeEventListener("abort", hangUp);
        if (cancelled) reject(new CancelledError({ text, tokens: received, vouchers, paid: signed - start, model, finish: "stop" }));
        else reject(new Error(ended ?? "the provider hung up before finishing"));
      });
      ws.on("message", (raw) => {
        // After a cancel, Pepe still signs for the tokens that were on their way. Otherwise each
        // cancel would leave a small debt, until the provider stops serving the channel.
        if (ended !== undefined && !cancelled) return;
        try {
          onMessage(JSON.parse(String(raw)) as ProviderMsg);
        } catch (e) {
          stop(`bad message from the provider: ${(e as Error).message}`);
        }
      });
      const onMessage = (msg: ProviderMsg) => {
        switch (msg.type) {
          case "ready":
            price = BigInt(msg.pricePerToken);
            model = msg.model;
            if (price <= 0n) return stop("the provider sent an invalid price");
            if (price > this.maxPricePerToken) return stop(`the provider asks ${price} per token, more than the ${this.maxPricePerToken} Pepe accepts`);
            if (BigInt(msg.paid) !== start) return stop(`the provider says ${msg.paid} is paid, but Pepe signed ${start}`);
            return;
          case "tokens": {
            // Pepe counts the tokens itself from the text it actually received.
            if (price === 0n) return stop("tokens before a price");
            text += msg.text;
            const tokens = estimateTokens(text) - received;
            received += tokens;
            ev.onText?.(msg.text);
            const amount = start + BigInt(received) * price;
            if (BigInt(msg.owed) > amount) {
              return stop(`provider claims ${msg.owed} but only ${amount} was delivered; refusing to pay`);
            }
            if (amount - start > capPerRequest) {
              return stop("per-request cap reached");
            }
            if (amount === signed) return; // a few letters more, but not yet another token
            const t0 = performance.now();
            const v = signer.sign(c.channel, amount, passphrase);
            const signMs = performance.now() - t0;
            // Saved before it is sent: after a crash Pepe must never think it signed less than it did.
            signed = amount;
            this.saveOne({ ...c, signed: signed.toString() });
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
