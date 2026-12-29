import type { AddressInfo } from "node:net";
/**
 * The demo's HTTP routes (page, state, answers, attacks, reclaim, owner actions), built
 * from what they need so tests can run them with a fake Pepe and fake attacks.
 * `src/demo/server.ts` wires them to the real keys, providers and port.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { WebSocketServer } from "ws";
import { ROOT } from "../lib/config.ts";
import { announceHeaders } from "../lib/announce.ts";
import type { Actors } from "../lib/actors.ts";
import { readChannel } from "../lib/channel.ts";
import type { Provider } from "../provider/provider.ts";
import type { Pepe } from "../agent/pepe.ts";
import { ATTACK_MAX_TOKENS, ATTACK_PROMPT, ATTACKS, answerNeeds, CONTROLS, type AttackDef, type ControlDef, withLiveRules } from "./attacks.ts";
import { explain } from "../lib/explain.ts";
import { freeze, isFrozen, unfreeze } from "../owner/freeze.ts";
import { sameSite as isSameSite } from "../lib/same-site.ts";

export interface DemoProvider {
  id: string;
  label: string;
  /** The WebSocket path this provider answers on. */
  path: string;
  p: Provider;
}

export interface DemoDeps {
  a: Actors;
  pepe: Pepe;
  /** The first one is the default (Pepe's `dep.provider`). */
  providers: DemoProvider[];
  port: number;
  host: string;
  attacks?: AttackDef[];
  /** Payments the leash must allow, shown apart from the attacks. */
  controls?: ControlDef[];
}

export interface Demo {
  http: Server;
  sameSite(req: IncomingMessage): boolean;
  recordTx(label: string, hash: string): void;
  /** The transactions shown on the page, newest first. */
  txs: { label: string; hash: string; at: string }[];
  stats: { vouchersSigned: number; vouchersVerified: number; tokensPaid: number; signMsTotal: number };
}

/** One thing at a time uses Pepe's channel: an answer, an attack or a reclaim. */
export const BUSY = "busy: an answer, an attack or a reclaim is using Pepe's channel right now; try again when it ends";

/** Said when the provider holds no voucher to cash, which happens when attacks run before the first question. */
export const NOTHING_TO_CASH = "nothing to cash yet: the provider holds no payment from Pepe on this channel. Ask one question first: Pepe pays for its answer, and for any tokens an attack left unpaid.";

/** The streaming routes that move money. POST only: any web page can cause a GET with an image or a link. */
const SPENDING = new Set(["/api/ask", "/api/reclaim"]);
const MAX_ANSWER_TOKENS = 1500;

/** A request with a missing or misspelt setting. Nothing is signed, and the answer is a 400. */
class BadRequest extends Error {}

/** True for the owner's key, false for Pepe's. A misspelt "agent" must never sign with the owner's key. */
function signsAsOwner(url: URL): boolean {
  const as = url.searchParams.get("as") ?? "owner";
  if (as !== "owner" && as !== "agent") throw new BadRequest('as must be "owner" or "agent"');
  return as === "owner";
}

/** JSON for the page. U+2028 and U+2029 are escaped: the page reads an event's data as one line, and they end a line. */
const toJson = (body: unknown) =>
  JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)).replace(/[\u2028\u2029]/g, (c) => (c === "\u2028" ? "\\u2028" : "\\u2029"));

/** Takes payments over WebSocket on the demo's port. Each provider answers on its own path, and the first one on any other. The handshake says which one it is and what it asks. */
export function acceptPayments(demo: Pick<Demo, "http" | "sameSite">, providers: DemoProvider[]): WebSocketServer {
  const wss = new WebSocketServer({ server: demo.http, verifyClient: (info: { req: IncomingMessage }) => demo.sameSite(info.req) });
  const at = (req: IncomingMessage) => {
    const path = URL.parse(req.url ?? "/", "http://x")?.pathname;
    return (providers.find((x) => x.path === path) ?? providers[0]!).p;
  };
  wss.on("headers", (headers, req) => void headers.push(...announceHeaders(at(req))));
  return wss.on("connection", (ws, req) => at(req).handle(ws));
}

export function createDemo({ a, pepe, providers, port, host, attacks = ATTACKS, controls = CONTROLS }: DemoDeps): Demo {
  // Port 0 means "any free port" (tests): check against the port the server actually got.
  const livePort = () => port || ((http.address() as AddressInfo | null)?.port ?? 0);
  const sameSite = (req: { headers: Record<string, string | string[] | undefined> }) => isSameSite(req.headers, livePort(), host);
  /** Where Pepe reaches this server. Bound to one address, it does not answer on localhost. */
  const self = () => `ws://${["", "0.0.0.0", "::"].includes(host) ? "localhost" : host.includes(":") ? `[${host}]` : host}:${livePort()}`;
  const stats = { vouchersSigned: 0, vouchersVerified: 0, tokensPaid: 0, signMsTotal: 0 };
  const txs: { label: string; hash: string; at: string }[] = [];
  const recordTx = (label: string, hash: string) => void txs.unshift({ label, hash, at: new Date().toISOString() });
  const provider = providers[0]!;
  /** The provider named in ?p, or the first one when the request names none. */
  const pick = (url: URL) => {
    const id = url.searchParams.get("p");
    const found = id === null ? provider : providers.find((x) => x.id === id);
    if (!found) throw new BadRequest("unknown provider");
    return found;
  };
  /**
   * Pepe's channel to this provider, able to pay a whole answer. Whatever that took is on the page's list:
   * an open, or a top-up, which `ensureChannel` reports only in its log (test/demo-app.test.ts runs the real Pepe).
   */
  async function readyChannel(prov: DemoProvider, prompt: string, maxTokens: number, log: (s: string) => void = () => {}) {
    // As in `pnpm agent`: a price above Pepe's caps must not lock a deposit.
    pepe.checkAnnounced({ price: prov.p.pricePerToken, inputPrice: prov.p.inputPricePerToken }, prov.p.address);
    const before = pepe.current(prov.p.address)?.openTx;
    const watch = (s: string) => {
      const topUp = s.match(/^topped the channel up .* tx (\S+)$/)?.[1];
      if (topUp) recordTx(`Pepe tops up its channel to ${prov.label} (through channel-guard)`, topUp);
      log(s);
    };
    const c = await pepe.ensureChannel(5_000_000n, prov.p.address, watch, answerNeeds(pepe, prompt, maxTokens, prov.p.address));
    if (c.openTx && c.openTx !== before) recordTx(`Pepe opens a channel to ${prov.label} (through channel-guard)`, c.openTx);
    return c;
  }
  const json = (res: ServerResponse, code: number, body: unknown) =>
    res.writeHead(code, { "content-type": "application/json" }).end(toJson(body));

  /** An owner action that failed. Only a refusal by a contract or the Soroban host is one; anything else (the RPC did not answer) proves nothing, so it is an error. */
  const notAllowed = (res: ServerResponse, e: unknown) => {
    const x = explain(e, a.dep.channelGuard);
    if (x.by === "client" || x.by.startsWith("Stellar network")) return json(res, 502, { error: x.detail });
    json(res, 200, { ok: false, ...x });
  };

  async function state(prov = providers[0]!) {
    const c = pepe.current(prov.p.address);
    const [balance, spent] = await Promise.all([
      a.sb.read(a.dep.usdc, "balance", new Address(a.dep.pepeAccount).toScVal()),
      a.sb.read(a.dep.channelGuard, "spent_today", xdr.ScVal.scvU32(a.dep.agentRuleId), new Address(a.dep.pepeAccount).toScVal()),
    ]);
    let channel = null;
    if (c) {
      try {
        const st = await readChannel(a.sb, c.channel);
        channel = { ...st, signed: c.signed, providerHas: prov.p.bestVoucher(c.channel)?.amount ?? 0n, openTx: c.openTx };
      } catch {
        channel = null;
      }
    }
    const list = await Promise.all(
      providers.map(async (x) => {
        const pc = pepe.current(x.p.address);
        let st = null;
        if (pc) {
          try {
            st = await readChannel(a.sb, pc.channel);
          } catch {
            st = null;
          }
        }
        const who = [xdr.ScVal.scvU32(a.dep.agentRuleId), new Address(a.dep.pepeAccount).toScVal(), new Address(x.p.address).toScVal()];
        // Older channel-guard deployments have no per-provider limit: show none.
        const [limit, spentToday] = await Promise.all([
          a.sb.read(a.dep.channelGuard, "provider_limit", ...who).catch(() => null),
          a.sb.read(a.dep.channelGuard, "provider_spent_today", ...who).catch(() => null),
        ]);
        return {
          id: x.id,
          label: x.label,
          address: x.p.address,
          channel: pc?.channel ?? null,
          open: !!st && st.closeEffectiveAt === undefined && st.balance > 0n,
          paid: pc?.signed ?? "0",
          limit: limit ?? null,
          spentToday: spentToday ?? null,
        };
      }),
    );
    const params = (await a.sb.read(a.dep.channelGuard, "params", xdr.ScVal.scvU32(a.dep.agentRuleId), new Address(a.dep.pepeAccount).toScVal())) as { daily_limit: bigint; providers: string[] };
    const frozen = await isFrozen(a);
    // The page shows the model: look for one started after the demo.
    await provider.p.llm.refresh?.();
    return {
      dep: a.dep,
      dailyLimit: params.daily_limit,
      frozen,
      providers: list,
      llm: provider.p.llm.name,
      pepeBalance: balance,
      spentToday: spent,
      channel,
      stats,
      txs,
    };
  }

  let busy = false;

  /** Static files the page needs. A fixed list, so no path from the request ever reaches the disk. */
  const STATIC: Record<string, [string, string]> = {
    "/vendor/motion.js": ["node_modules/motion/dist/motion.js", "text/javascript; charset=utf-8"],
    "/orbit.js": ["web/orbit.js", "text/javascript; charset=utf-8"],
    "/micro.js": ["web/micro.js", "text/javascript; charset=utf-8"],
    "/icon.svg": ["web/icon.svg", "image/svg+xml"],
    "/favicon.ico": ["web/favicon.ico", "image/x-icon"],
    "/apple-icon.png": ["web/apple-icon.png", "image/png"],
    "/og.png": ["web/og.png", "image/png"],
    "/manifest.webmanifest": ["web/manifest.webmanifest", "application/manifest+json"],
    "/robots.txt": ["web/robots.txt", "text/plain; charset=utf-8"],
    "/demo-poster.jpg": ["docs/demo-poster.jpg", "image/jpeg"],
    "/demo.mp4": ["docs/demo.mp4", "video/mp4"],
    "/demo.vtt": ["docs/demo.vtt", "text/vtt; charset=utf-8"],
    "/demo-uncut-v5.mp4": ["docs/demo-uncut-v5.mp4", "video/mp4"],
  };

  /** Reads the file before it sends anything, so a missing one is a clean 404. */
  const sendFile = (res: ServerResponse, file: string, headers: Record<string, string>) => {
    let body: Buffer;
    try {
      body = readFileSync(join(ROOT, file));
    } catch {
      return json(res, 404, { error: `${file} is missing on this machine` });
    }
    res.writeHead(200, headers).end(body);
  };

  const http = createServer(async (req, res) => {
    if (!sameSite(req)) return json(res, 403, { error: "the demo only answers its own page on this machine" });
    // "//" is a valid request line but not a valid URL, and an error thrown here would end the process.
    const url = URL.parse(req.url ?? "/", "http://x");
    if (!url) return json(res, 400, { error: "that is not a valid address" });
    try {
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        // Like the hosted page (scripts/site-config.mjs): no other site may show it in a frame.
        sendFile(res, "web/index.html", { "content-type": "text/html; charset=utf-8", "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY" });
      } else if (req.method === "GET" && STATIC[url.pathname]) {
        const [file, type] = STATIC[url.pathname]!;
        sendFile(res, file, { "content-type": type, "cache-control": "public, max-age=300" });
      } else if (req.method === "GET" && url.pathname === "/api/state") {
        json(res, 200, await state(pick(url)));
      } else if (req.method === "GET" && url.pathname === "/api/attacks") {
        json(res, 200, attacks.map(({ id, title, who }) => ({ id, title, who })));
      } else if (req.method === "GET" && url.pathname === "/api/controls") {
        json(res, 200, controls.map(({ id, title }) => ({ id, title })));
      } else if (req.method === "POST" && url.pathname.startsWith("/api/control/")) {
        // Simulation only: it sends nothing and does not use Pepe's channel, so it needs no busy flag.
        const ctl = controls.find((x) => x.id === url.pathname.split("/").pop());
        if (!ctl) return json(res, 404, { error: "unknown control" });
        json(res, 200, await ctl.run({ ...a, dep: await withLiveRules(a) }));
      } else if (req.method !== "POST" && SPENDING.has(url.pathname)) {
        res.setHeader("allow", "POST");
        json(res, 405, { error: `${url.pathname} moves money, so it answers only POST` });
      } else if (req.method === "POST" && url.pathname === "/api/ask") {
        // Server-sent events: text, voucher, info, done, error.
        // Checked before anything can open or top up a channel.
        const asked = Number(url.searchParams.get("max") ?? 300);
        if (!Number.isSafeInteger(asked) || asked < 1) return json(res, 400, { error: "max must be a whole number of tokens, 1 or more" });
        const maxTokens = Math.min(asked, MAX_ANSWER_TOKENS);
        const prov = pick(url);
        if (busy) return json(res, 409, { error: BUSY });
        busy = true;
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        const emit = (event: string, data: unknown) =>
          res.write(`event: ${event}\ndata: ${toJson(data)}\n\n`);
        // The page closed or lost the stream: stop paying for an answer nobody reads.
        // (The response's "close", not the request's: a request with no body closes as soon as it is read.)
        const gone = new AbortController();
        res.on("close", () => gone.abort());
        try {
          const prompt = (url.searchParams.get("prompt") || "What is a payment channel?").slice(0, 500);
          const c = await readyChannel(prov, prompt, maxTokens, (s) => emit("info", s));
          const r = await pepe.ask(`${self()}${prov.path}`, c, prompt, maxTokens, {
            signal: gone.signal,
            onText: (t) => emit("text", t),
            onVoucher: (amount, tokens, ms) => {
              stats.vouchersSigned++;
              stats.tokensPaid += tokens;
              stats.signMsTotal += ms;
              emit("voucher", { amount, tokens, ms, price: prov.p.pricePerToken });
            },
          });
          emit("done", r);
        } catch (e) {
          const x = explain(e, a.dep.channelGuard);
          emit("error", x.by.startsWith("channel-guard") ? `Blocked by ${x.by}` : (e as Error).message);
        } finally {
          busy = false;
          res.end();
        }
      } else if (req.method === "POST" && url.pathname.startsWith("/api/attack/")) {
        const atk = attacks.find((x) => x.id === url.pathname.split("/").pop());
        if (!atk) return json(res, 404, { error: "unknown attack" });
        // An attack uses Pepe's channel too: run while an answer streams, the provider would refuse it
        // ("channel already in use") and the attack would prove nothing.
        if (busy) return json(res, 409, { error: BUSY });
        busy = true;
        try {
          const c = await readyChannel(provider, ATTACK_PROMPT, ATTACK_MAX_TOKENS);
          const r = await atk.run({ ...a, dep: await withLiveRules(a) }, { channel: c.channel, providerUrl: self() });
          // The attack leaves tokens unpaid on Pepe's real channel: its next question settles them.
          if (r.unpaid) pepe.acknowledge(c.provider, BigInt(r.unpaid));
          json(res, 200, r);
        } finally {
          busy = false;
        }
      } else if (req.method === "POST" && url.pathname === "/api/reclaim") {
        // Server-sent events: info, done, error. Takes about a minute (the refund waiting period).
        const prov = pick(url);
        if (busy) return json(res, 409, { error: BUSY });
        busy = true;
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        const emit = (event: string, data: unknown) =>
          res.write(`event: ${event}\ndata: ${toJson(data)}\n\n`);
        try {
          const r = await pepe.reclaim((s) => emit("info", s), prov.p.address);
          // One pair of transactions per channel reclaimed (several after a key rotation or a lost open).
          for (const c of r.channels ?? [r]) {
            if (c.closeTx) recordTx(`Pepe starts the close of ${c.channel.slice(0, 6)}… alone (the provider gets 12 ledgers to cash its last voucher)`, c.closeTx);
            if (c.refundTx) recordTx(`Pepe takes the rest of ${c.channel.slice(0, 6)}… back after the waiting period`, c.refundTx);
          }
          emit("done", r);
        } catch (e) {
          const x = explain(e, a.dep.channelGuard);
          emit("error", x.by.startsWith("channel-guard") ? `Blocked by ${x.by}` : (e as Error).message);
        } finally {
          busy = false;
          res.end();
        }
      } else if (req.method === "POST" && url.pathname === "/api/limit") {
        // The owner (rule 0) changes the daily budget, or one provider's share of it
        // (?scope=a|b, 0 removes the cap). The same call signed with Pepe's key must fail.
        const amountText = url.searchParams.get("usdc") ?? "";
        // Plain digits only: 0 removes a provider's cap, so a missing or too small amount must not turn into 0.
        if (!/^\d+(\.\d{1,7})?$/.test(amountText)) return json(res, 400, { error: "usdc must be a plain number with at most 7 decimals" });
        const usdc = Number(amountText);
        const scope = url.searchParams.get("scope");
        const target = scope === null ? undefined : providers.find((x) => x.id === scope);
        if (scope !== null && !target) return json(res, 400, { error: "unknown provider" });
        const tooLow = !target && usdc === 0;
        if (tooLow || usdc > 100) return json(res, 400, { error: "the limit must be between 0 and 100 USDC" });
        const asOwner = signsAsOwner(url);
        const amount = nativeToScVal(BigInt(Math.round(usdc * 1e7)), { type: "i128" });
        const rest = [xdr.ScVal.scvU32(a.dep.agentRuleId), new Address(a.dep.pepeAccount).toScVal()];
        const [fn, args, what] = target
          ? ["set_provider_limit", [new Address(target.p.address).toScVal(), amount, ...rest], usdc ? `${target.label}'s daily limit to ${usdc} USDC` : `no limit of its own for ${target.label}`]
          : ["set_daily_limit", [amount, ...rest], `the daily limit to ${usdc} USDC`];
        try {
          const tx = await a.sb.invoke(a.dep.channelGuard, fn, args, asOwner ? a.owner : a.agent);
          recordTx(`${asOwner ? "The owner" : "Pepe's key (!)"} sets ${what}`, tx.hash);
          json(res, 200, { ok: true, hash: tx.hash });
        } catch (e) {
          notAllowed(res, e);
        }
      } else if (req.method === "POST" && url.pathname === "/api/freeze") {
        // The owner's emergency stop (?on=1|0). ?as=agent shows Pepe's key failing to lift it.
        // Any other value is refused: a mistyped stop must not lift the freeze and answer "ok".
        const onText = url.searchParams.get("on");
        if (onText !== "1" && onText !== "0") return json(res, 400, { error: "on must be 1 (freeze) or 0 (unfreeze)" });
        const on = onText === "1";
        const asOwner = signsAsOwner(url);
        if (on && !asOwner) return json(res, 400, { error: "only unfreezing can be tried as Pepe" });
        try {
          const tx = on ? await freeze(a) : await unfreeze(a, asOwner ? a.owner : a.agent);
          if (tx) recordTx(`${asOwner ? "The owner" : "Pepe's key (!)"} ${on ? "freezes" : "unfreezes"} Pepe`, tx.hash);
          json(res, 200, { ok: true, hash: tx?.hash ?? null });
        } catch (e) {
          notAllowed(res, e);
        }
      } else if (req.method === "POST" && url.pathname === "/api/close") {
        const prov = pick(url);
        const c = pepe.current(prov.p.address);
        if (!c) return json(res, 400, { error: "nothing to cash: Pepe has no open channel with this provider" });
        if (!prov.p.bestVoucher(c.channel)?.amount) return json(res, 400, { error: NOTHING_TO_CASH });
        const tx = await prov.p.close(c.channel);
        recordTx(`${prov.label} closes its channel with Pepe's last voucher`, tx.hash);
        json(res, 200, tx);
      } else res.writeHead(404).end();
    } catch (e) {
      json(res, e instanceof BadRequest ? 400 : 500, { error: (e as Error).message });
    }
  });

  return { http, sameSite, recordTx, txs, stats };
}
