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
import { Soroban } from "../lib/soroban.ts";
import { explain } from "../lib/explain.ts";
import { CommitmentSigner, directTransfer, openChannel, settleWith } from "../lib/channel.ts";
import { parseProviderMsg, send } from "../lib/protocol.ts";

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
  providerUrl?: string;
}

/** An attack that was not tried. */
const notRun = (def: Omit<AttackDef, "run">, detail: string): AttackResult => ({ id: def.id, title: def.title, who: def.who, blocked: false, by: "not run", detail, notRun: true });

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
        openChannel(a.sb, a.agent, { provider: Keypair.random().publicKey(), amount: USDC(0.1), refundWaitingPeriod: 12, commitment: a.commitment }),
      ),
  },
  {
    id: "over-budget",
    title: "Pepe opens a 6 USDC channel; its daily budget is 5 USDC",
    who: "agent",
    run: (a) =>
      expectBlocked(a, ATTACKS[1]!, () =>
        openChannel(a.sb, a.agent, { provider: a.dep.provider, amount: USDC(6), refundWaitingPeriod: 12, commitment: a.commitment }),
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
        openChannel(a.sb, a.agent, { provider: a.dep.provider, amount: USDC(0.1), refundWaitingPeriod: 6_300_000, commitment: a.commitment }),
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
    id: "thief-voucher-key",
    title: "A thief with Pepe's key opens a channel whose vouchers it can sign itself",
    who: "agent",
    run: (a) =>
      expectBlocked(a, ATTACKS[5]!, () =>
        openChannel(a.sb, a.agent, { provider: a.dep.provider, amount: USDC(0.1), refundWaitingPeriod: 12, commitment: CommitmentSigner.random() }),
      ),
  },
  {
    id: "forged-voucher",
    title: "Provider closes Pepe's channel with a voucher it signed itself for the full deposit",
    who: "provider",
    run: async (a, ctx) => {
      const def = ATTACKS[6]!;
      if (!ctx.channel) return notRun(def, "needs an open channel");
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
      const def = ATTACKS[7]!;
      if (!ctx.channel) return notRun(def, "needs an open channel");
      const sb = new Soroban(a.dep, a.provider);
      // A genuine signature by Pepe's real commitment key, but for another channel: the commitment binds the channel address.
      const other = a.commitment.sign(a.dep.factory, USDC(0.01), a.sb.passphrase);
      return expectBlocked(a, def, () => settleWith(sb, "settle", { channel: ctx.channel!, amount: other.amount, sig: other.sig }));
    },
  },
  {
    id: "stop-paying",
    title: "Pepe keeps reading tokens but stops sending vouchers",
    who: "agent",
    run: async (_a, ctx) => {
      const def = ATTACKS[8]!;
      if (!ctx.channel || !ctx.providerUrl) return notRun(def, "needs a channel and a running provider");
      return new Promise<AttackResult>((resolve) => {
        const ws = new WebSocket(ctx.providerUrl!);
        let tokens = 0;
        let price = 0n;
        ws.on("open", () => send(ws, { type: "open", channel: ctx.channel!, prompt: "Write a long essay about orbits.", maxTokens: 400 }));
        ws.on("message", (raw) => {
          const m = parseProviderMsg(String(raw));
          if (!m) return;
          if (m.type === "ready") price = BigInt(m.pricePerToken);
          if (m.type === "tokens") tokens += m.tokens;
          if (m.type === "error") {
            ws.close();
            // Any other error (busy, channel closing) proves nothing about the cut-off.
            const cut = /payment stopped|still unpaid/.test(m.reason);
            const unpaid = (BigInt(tokens) * price).toString();
            const detail = `${m.reason}; Pepe got ${tokens} unpaid tokens`;
            resolve(cut ? { ...def, blocked: true, by: "provider cut-off (credit window)", detail, unpaid } : { ...notRun(def, detail), unpaid });
          }
          if (m.type === "done") resolve({ ...def, blocked: false, by: "nothing", detail: `received ${tokens} tokens without paying` });
        });
        ws.on("error", (e) => resolve(notRun(def, e.message)));
        // Settles nothing if an answer above came first.
        ws.on("close", () => resolve(notRun(def, "the provider hung up without saying why")));
      });
    },
  },
];

