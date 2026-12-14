/**
 * Pepe, the paying agent. It opens a channel from its smart account (on
 * channel-guard's leash), then pays per token: after each batch of tokens it
 * signs a cumulative voucher for exactly what it received. It refuses to sign
 * for tokens it never got or above its per-request cap.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import { dataDir } from "../lib/config.ts";
import type { Actors } from "../lib/actors.ts";
import { CommitmentSigner, closeStart, openChannel, readChannel, refund } from "../lib/channel.ts";
import { Address } from "@stellar/stellar-sdk";
import { estimateTokens } from "../lib/llm.ts";
import { send, type ProviderMsg } from "../lib/protocol.ts";

interface SavedChannel {
  channel: string;
  provider: string;
  commitmentSecretHex: string;
  /** Highest amount Pepe has signed so far. */
  signed: string;
  openTx: string;
}

export interface AskEvents {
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

  constructor(readonly a: Actors) {}

  private loadAll(): Record<string, SavedChannel> {
    return existsSync(this.file) ? (JSON.parse(readFileSync(this.file, "utf8")) as Record<string, SavedChannel>) : {};
  }

  private saveOne(c: SavedChannel): void {
    mkdirSync(dataDir(), { recursive: true });
    const all = this.loadAll();
    all[c.provider] = c;
    writeFileSync(this.file, JSON.stringify(all, null, 2), { mode: 0o600 });
  }

  current(provider = this.a.dep.provider): SavedChannel | undefined {
    return this.loadAll()[provider];
  }

  /** Reuses the open channel to this provider if it still has balance, else opens a new one. */
  async ensureChannel(deposit: bigint, provider = this.a.dep.provider, log: (s: string) => void = () => {}): Promise<SavedChannel> {
    const saved = this.current(provider);
    if (saved) {
      try {
        const st = await readChannel(this.a.sb, saved.channel);
        if (st.closeEffectiveAt === undefined && st.deposited - BigInt(saved.signed) > 0n && st.withdrawn === 0n) return saved;
      } catch {
        /* closed or gone: open a new one */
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

  ask(url: string, c: SavedChannel, prompt: string, maxTokens: number, ev: AskEvents = {}): Promise<AskResult> {
    const signer = new CommitmentSigner(c.commitmentSecretHex);
    const passphrase = this.a.sb.passphrase;
    const capPerRequest = BigInt(maxTokens) * 2_000n; // never pay above 2x the list price for this request
    let price = 0n;
    let signed = BigInt(c.signed);
    const start = signed;
    let received = 0;
    let vouchers = 0;
    let text = "";
    let model = "";

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const finish = (reportedOutputTokens?: number) => {
        ws.close();
        resolve({ text, tokens: received, vouchers, paid: signed - start, model, reportedOutputTokens });
      };
      ws.on("open", () => send(ws, { type: "open", channel: c.channel, prompt, maxTokens }));
      ws.on("error", reject);
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as ProviderMsg;
        switch (msg.type) {
          case "ready":
            price = BigInt(msg.pricePerToken);
            model = msg.model;
            if (BigInt(msg.paid) !== signed) {
              // The provider remembers less than Pepe signed (e.g. it lost state): continue from the higher value.
              signed = BigInt(msg.paid) > signed ? BigInt(msg.paid) : signed;
            }
            return;
          case "tokens": {
            // Pepe counts the tokens itself from the text it actually received.
            const tokens = estimateTokens(msg.text);
            received += tokens;
            text += msg.text;
            ev.onText?.(msg.text);
            const amount = start + BigInt(received) * price;
            if (BigInt(msg.owed) > amount) {
              ws.close();
              return reject(new Error(`provider claims ${msg.owed} but only ${amount} was delivered; refusing to pay`));
            }
            if (amount - start > capPerRequest) {
              ws.close();
              return reject(new Error("per-request cap reached"));
            }
            const t0 = performance.now();
            const v = signer.sign(c.channel, amount, passphrase);
            const signMs = performance.now() - t0;
            send(ws, { type: "voucher", amount: v.amount.toString(), sig: v.sig });
            signed = amount;
            vouchers++;
            this.saveOne({ ...c, signed: signed.toString() });
            ev.onVoucher?.(amount, tokens, signMs);
            return;
          }
          case "done":
            return finish(msg.outputTokens);
          case "error":
            ws.close();
            return reject(new Error(`provider: ${msg.reason}`));
        }
      });
    });
  }
}
