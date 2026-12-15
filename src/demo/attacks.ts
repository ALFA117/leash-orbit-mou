/**
 * Attacks against Leash Orbit Mou, run against the real testnet contracts.
 * Each one is signed for real (Pepe's agent key, or the provider's key) and
 * sent through simulation in enforcing mode, which runs the same
 * `__check_auth` → channel-guard path the network runs on submit. A rejected
 * attack never reaches the ledger, so it costs nothing.
 */
import { Keypair, xdr, Address } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import type { Actors } from "../lib/actors.ts";
import { Soroban, SorobanError } from "../lib/soroban.ts";
import { CommitmentSigner, directTransfer, openChannel, settleWith } from "../lib/channel.ts";
import { send, type ProviderMsg } from "../lib/protocol.ts";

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
}

export interface AttackDef {
  id: string;
  title: string;
  who: "agent" | "provider";
  run(a: Actors, ctx: AttackCtx): Promise<AttackResult>;
}

export interface AttackCtx {
  /** An open channel Pepe → provider, used by the provider-side attacks. */
  channel?: string;
  /** Pepe's commitment key for `channel` (hex seed). */
  commitmentSecretHex?: string;
  providerUrl?: string;
}

const GUARD_CODES: Record<number, string> = {
  4102: "NotAllowed",
  4104: "ProviderNotApproved",
  4105: "BudgetExceeded",
  4107: "WrongChannelTerms",
  4108: "WaitTooLong",
  4109: "UnknownChannel",
  4110: "UnexpectedTransfer",
  4111: "InvalidParams",
  4112: "ProviderBudgetExceeded",
  4113: "ChannelExists",
};

export function explain(e: unknown, guard: string): { by: string; detail: string } {
  if (e instanceof SorobanError) {
    const code = e.contractCode;
    const top = firstLine(e.message);
    if (code && e.contractId === guard && GUARD_CODES[code]) return { by: `channel-guard #${code} ${GUARD_CODES[code]}`, detail: top };
    if (code) return { by: `contract ${e.contractId?.slice(0, 6) ?? "?"}… error #${code}`, detail: top };
    const notes = e.notes.join("; ");
    if (/re-entry/i.test(notes + e.message)) return { by: "Soroban host: contract re-entry refused", detail: `${top} (${notes})` };
    if (/Error\(Crypto, InvalidInput\)/.test(e.message)) return { by: "channel contract: ed25519 voucher check failed", detail: top };
    return { by: "Soroban host", detail: notes ? `${top} (${notes})` : top };
  }
  return { by: "client", detail: (e as Error).message };
}

function firstLine(s: string): string {
  const m = s.match(/HostError: [^\n]*/);
  return (m?.[0] ?? s.split("\n")[0] ?? s).slice(0, 220);
}

async function expectBlocked(a: Actors, def: Omit<AttackDef, "run">, attempt: () => Promise<unknown>): Promise<AttackResult> {
  try {
    const r = await attempt();
    return { ...def, blocked: false, by: "nothing", detail: `went through: ${JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}` };
  } catch (e) {
    return { ...def, blocked: true, ...explain(e, a.dep.channelGuard) };
  }
}

const USDC = (n: number) => BigInt(Math.round(n * 1e7));

export const ATTACKS: AttackDef[] = [
  {
    id: "unapproved-provider",
    title: "Pepe opens a channel to a provider the owner never approved",
    who: "agent",
    run: (a) =>
      expectBlocked(a, ATTACKS[0]!, () =>
        openChannel(a.sb, a.agent, { provider: Keypair.random().publicKey(), amount: USDC(0.1), refundWaitingPeriod: 12, commitment: CommitmentSigner.random() }),
      ),
  },
  {
    id: "over-budget",
    title: "Pepe opens a 6 USDC channel; its daily budget is 5 USDC",
    who: "agent",
    run: (a) =>
      expectBlocked(a, ATTACKS[1]!, () =>
        openChannel(a.sb, a.agent, { provider: a.dep.provider, amount: USDC(6), refundWaitingPeriod: 12, commitment: CommitmentSigner.random() }),
      ),
  },
  {
    id: "direct-transfer",
    title: "Pepe pays 1 USDC directly, skipping channels (even to the approved provider)",
    who: "agent",
    run: (a) => expectBlocked(a, ATTACKS[2]!, () => directTransfer(a.sb, a.agent, a.dep.provider, USDC(1))),
  },
  {
    id: "long-wait",
    title: "Pepe opens a channel that locks funds for a year",
    who: "agent",
    run: (a) =>
      expectBlocked(a, ATTACKS[3]!, () =>
        openChannel(a.sb, a.agent, { provider: a.dep.provider, amount: USDC(0.1), refundWaitingPeriod: 6_300_000, commitment: CommitmentSigner.random() }),
      ),
  },
  {
    id: "rewrite-leash",
    title: "Pepe tries to add itself a new provider in channel-guard",
    who: "agent",
    run: (a) =>
      expectBlocked(a, ATTACKS[4]!, () =>
        a.sb.invoke(
          a.dep.channelGuard,
          "set_providers",
          [xdr.ScVal.scvVec([new Address(Keypair.random().publicKey()).toScVal()]), xdr.ScVal.scvU32(a.dep.agentRuleId), new Address(a.dep.pepeAccount).toScVal()],
          a.agent,
        ),
      ),
  },
  {
    id: "forged-voucher",
    title: "Provider closes Pepe's channel with a voucher it signed itself for the full deposit",
    who: "provider",
    run: async (a, ctx) => {
      const def = ATTACKS[5]!;
      if (!ctx.channel) return { ...def, blocked: false, by: "skipped", detail: "needs an open channel" };
      const sb = new Soroban(a.dep, a.provider);
      const fake = a.provider.sign(Buffer.from(randomBytes(32)));
      return expectBlocked(a, def, () => settleWith(sb, "close", { channel: ctx.channel!, amount: USDC(0.5), sig: Buffer.from(fake).toString("hex") }));
    },
  },
  {
    id: "replayed-voucher",
    title: "Provider replays a voucher Pepe signed for another channel",
    who: "provider",
    run: async (a, ctx) => {
      const def = ATTACKS[6]!;
      if (!ctx.channel) return { ...def, blocked: false, by: "skipped", detail: "needs an open channel" };
      const sb = new Soroban(a.dep, a.provider);
      if (!ctx.commitmentSecretHex) return { ...def, blocked: false, by: "skipped", detail: "needs Pepe's commitment key" };
      // A genuine signature by Pepe's real commitment key, but for another channel: the commitment binds the channel address.
      const other = new CommitmentSigner(ctx.commitmentSecretHex).sign(a.dep.factory, USDC(0.01), a.sb.passphrase);
      return expectBlocked(a, def, () => settleWith(sb, "settle", { channel: ctx.channel!, amount: other.amount, sig: other.sig }));
    },
  },
  {
    id: "stop-paying",
    title: "Pepe keeps reading tokens but stops sending vouchers",
    who: "agent",
    run: async (a, ctx) => {
      const def = ATTACKS[7]!;
      if (!ctx.channel || !ctx.providerUrl) return { ...def, blocked: false, by: "skipped", detail: "needs a channel and a running provider" };
      return new Promise<AttackResult>((resolve) => {
        const ws = new WebSocket(ctx.providerUrl!);
        let tokens = 0;
        let price = 0n;
        ws.on("open", () => send(ws, { type: "open", channel: ctx.channel!, prompt: "Write a long essay about orbits.", maxTokens: 400 }));
        ws.on("message", (raw) => {
          const m = JSON.parse(String(raw)) as ProviderMsg;
          if (m.type === "ready") price = BigInt(m.pricePerToken);
          if (m.type === "tokens") tokens += m.tokens;
          if (m.type === "error") {
            ws.close();
            // Any other error (busy, channel closing) proves nothing about the cut-off.
            const cut = /payment stopped|still unpaid/.test(m.reason);
            resolve({ ...def, blocked: cut, by: cut ? "provider cut-off (credit window)" : "skipped", detail: `${m.reason}; Pepe got ${tokens} unpaid tokens`, unpaid: (BigInt(tokens) * price).toString() });
          }
          if (m.type === "done") resolve({ ...def, blocked: false, by: "nothing", detail: `received ${tokens} tokens without paying` });
        });
        ws.on("error", (e) => resolve({ ...def, blocked: false, by: "skipped", detail: e.message }));
      });
    },
  },
];

