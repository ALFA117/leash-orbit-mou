/**
 * `pnpm demo`: one process with the provider (WebSocket), Pepe, and a web page
 * at http://localhost:8787 that streams paid tokens and fires the attacks.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { WebSocketServer } from "ws";
import { ROOT } from "../lib/config.ts";
import { pickLlm } from "../lib/llm.ts";
import { loadActors } from "../lib/actors.ts";
import { readChannel } from "../lib/channel.ts";
import { Provider } from "../provider/provider.ts";
import { Pepe } from "../agent/pepe.ts";
import { ATTACKS } from "./attacks.ts";
import { explain } from "../lib/explain.ts";
import { freeze, isFrozen, unfreeze } from "../owner/freeze.ts";
import { sameSite as isSameSite } from "../lib/same-site.ts";

const PORT = Number(process.env.PORT ?? 8787);
// The demo signs with Pepe's keys, so it only listens on this machine unless HOST says otherwise.
const HOST = process.env.HOST ?? "127.0.0.1";
const sameSite = (req: { headers: Record<string, string | string[] | undefined> }) => isSameSite(req.headers, PORT, HOST);
const a = loadActors();
const pepe = new Pepe(a);
const stats = { vouchersSigned: 0, vouchersVerified: 0, tokensPaid: 0, signMsTotal: 0 };
const txs: { label: string; hash: string; at: string }[] = [];
const cashed = (label: string) => (_channel: string, amount: bigint, tx: { hash: string }) =>
  recordTx(`${label} saw Pepe's close and cashed its last voucher (${Number(amount) / 1e7} USDC)`, tx.hash);
const provider = new Provider(a.dep, a.provider, {
  onVoucher: () => stats.vouchersVerified++,
  onCashed: cashed("Provider A"),
}, await pickLlm());
// Every provider the owner approved gets its own WebSocket path. One daily budget covers them all.
const providers = [
  { id: "a", label: "Provider A", path: "/", p: provider },
  ...(a.provider2 ? [{ id: "b", label: "Provider B", path: "/b", p: new Provider(a.dep, a.provider2, { onVoucher: () => stats.vouchersVerified++, onCashed: cashed("Provider B") }, provider.llm) }] : []),
];
// Each provider watches its channels and cashes its last voucher if Pepe starts a close.
for (const x of providers) x.p.watch();
const pick = (url: URL) => providers.find((x) => x.id === url.searchParams.get("p")) ?? providers[0]!;
const json = (res: ServerResponse, code: number, body: unknown) =>
  res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
const recordTx = (label: string, hash: string) => txs.unshift({ label, hash, at: new Date().toISOString() });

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
  return {
    dep: a.dep,
    dailyLimit: params.daily_limit,
    frozen,
    providers: list,
    llm: provider.llm.name,
    pepeBalance: balance,
    spentToday: spent,
    channel,
    stats,
    txs,
  };
}

/** One thing at a time uses Pepe's channel: an answer, an attack or a reclaim. */
let busy = false;
const BUSY = "busy: an answer, an attack or a reclaim is using Pepe's channel right now; try again when it ends";

/** Static files the page needs. A fixed list, so no path from the request ever reaches the disk. */
const STATIC: Record<string, [string, string]> = {
  "/vendor/motion.js": ["node_modules/motion/dist/motion.js", "text/javascript; charset=utf-8"],
  "/icon.svg": ["web/icon.svg", "image/svg+xml"],
  "/apple-icon.png": ["web/apple-icon.png", "image/png"],
  "/og.png": ["web/og.png", "image/png"],
  "/manifest.webmanifest": ["web/manifest.webmanifest", "application/manifest+json"],
  "/robots.txt": ["web/robots.txt", "text/plain; charset=utf-8"],
  "/demo-poster.jpg": ["docs/demo-poster.jpg", "image/jpeg"],
  "/demo.mp4": ["docs/demo.mp4", "video/mp4"],
};

const http = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (!sameSite(req)) return json(res, 403, { error: "the demo only answers its own page on this machine" });
  try {
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(readFileSync(join(ROOT, "web", "index.html")));
    } else if (req.method === "GET" && STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname]!;
      res.writeHead(200, { "content-type": type, "cache-control": "public, max-age=300" }).end(readFileSync(join(ROOT, file)));
    } else if (req.method === "GET" && url.pathname === "/api/state") {
      json(res, 200, await state(pick(url)));
    } else if (req.method === "GET" && url.pathname === "/api/attacks") {
      json(res, 200, ATTACKS.map(({ id, title, who }) => ({ id, title, who })));
    } else if (req.method === "GET" && url.pathname === "/api/ask") {
      // Server-sent events: text, voucher, info, done, error.
      if (busy) return json(res, 409, { error: BUSY });
      busy = true;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      const emit = (event: string, data: unknown) =>
        res.write(`event: ${event}\ndata: ${JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}\n\n`);
      // The page closed or lost the stream: stop paying for an answer nobody reads.
      // (The response's "close", not the request's: a GET's request closes as soon as it is read.)
      const gone = new AbortController();
      res.on("close", () => gone.abort());
      try {
        const prompt = (url.searchParams.get("prompt") || "What is a payment channel?").slice(0, 500);
        const maxTokens = Math.min(Number(url.searchParams.get("max") ?? 300), 1500);
        const prov = pick(url);
        const before = pepe.current(prov.p.address)?.openTx;
        const c = await pepe.ensureChannel(5_000_000n, prov.p.address, (s) => emit("info", s));
        if (c.openTx && c.openTx !== before) recordTx(`Pepe opens a channel to ${prov.label} (through channel-guard)`, c.openTx);
        const r = await pepe.ask(`ws://localhost:${PORT}${prov.path}`, c, prompt, maxTokens, {
          signal: gone.signal,
          onText: (t) => emit("text", t),
          onVoucher: (amount, tokens, ms) => {
            stats.vouchersSigned++;
            stats.tokensPaid += tokens;
            stats.signMsTotal += ms;
            emit("voucher", { amount, tokens, ms });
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
      const atk = ATTACKS.find((x) => x.id === url.pathname.split("/").pop());
      if (!atk) return json(res, 404, { error: "unknown attack" });
      // An attack uses Pepe's channel too: run while an answer streams, the provider would refuse it
      // ("channel already in use") and the attack would prove nothing.
      if (busy) return json(res, 409, { error: BUSY });
      busy = true;
      try {
        const c = await pepe.ensureChannel(5_000_000n);
        const r = await atk.run(a, { channel: c.channel, providerUrl: `ws://localhost:${PORT}` });
        // The attack leaves tokens unpaid on Pepe's real channel: its next question settles them.
        if (r.unpaid) pepe.acknowledge(c.provider, BigInt(r.unpaid));
        json(res, 200, r);
      } finally {
        busy = false;
      }
    } else if (req.method === "GET" && url.pathname === "/api/reclaim") {
      // Server-sent events: info, done, error. Takes about a minute (the refund waiting period).
      if (busy) return json(res, 409, { error: BUSY });
      busy = true;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      const emit = (event: string, data: unknown) =>
        res.write(`event: ${event}\ndata: ${JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}\n\n`);
      try {
        const r = await pepe.reclaim((s) => emit("info", s), pick(url).p.address);
        if (r.closeTx) recordTx("Pepe starts the close alone (the provider gets 12 ledgers to cash its last voucher)", r.closeTx);
        if (r.refundTx) recordTx("Pepe takes the rest back after the waiting period", r.refundTx);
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
      const usdc = Number(url.searchParams.get("usdc"));
      const scope = url.searchParams.get("scope");
      const target = scope ? providers.find((x) => x.id === scope) : undefined;
      if (scope && !target) return json(res, 400, { error: "unknown provider" });
      const tooLow = target ? usdc < 0 : usdc <= 0;
      if (!Number.isFinite(usdc) || tooLow || usdc > 100) return json(res, 400, { error: "the limit must be between 0 and 100 USDC" });
      const asOwner = url.searchParams.get("as") !== "agent";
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
        json(res, 200, { ok: false, ...explain(e, a.dep.channelGuard) });
      }
    } else if (req.method === "POST" && url.pathname === "/api/freeze") {
      // The owner's emergency stop (?on=1|0). ?as=agent shows Pepe's key failing to lift it.
      const on = url.searchParams.get("on") === "1";
      const asOwner = url.searchParams.get("as") !== "agent";
      if (on && !asOwner) return json(res, 400, { error: "only unfreezing can be tried as Pepe" });
      try {
        const tx = on ? await freeze(a) : await unfreeze(a, asOwner ? a.owner : a.agent);
        if (tx) recordTx(`${asOwner ? "The owner" : "Pepe's key (!)"} ${on ? "freezes" : "unfreezes"} Pepe`, tx.hash);
        json(res, 200, { ok: true, hash: tx?.hash ?? null });
      } catch (e) {
        json(res, 200, { ok: false, ...explain(e, a.dep.channelGuard) });
      }
    } else if (req.method === "POST" && url.pathname === "/api/close") {
      const prov = pick(url);
      const c = pepe.current(prov.p.address);
      if (!c) return json(res, 400, { error: "no channel" });
      const tx = await prov.p.close(c.channel);
      recordTx(`${prov.label} closes its channel with Pepe's last voucher`, tx.hash);
      json(res, 200, tx);
    } else res.writeHead(404).end();
  } catch (e) {
    json(res, 500, { error: (e as Error).message });
  }
});

new WebSocketServer({ server: http, verifyClient: (info: { req: IncomingMessage }) => sameSite(info.req) }).on("connection", (ws, req) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  (providers.find((x) => x.path === path) ?? providers[0]!).p.handle(ws);
});
http.listen(PORT, HOST, () => {
  console.log(`Leash Orbit Mou demo on http://localhost:${PORT}`);
  console.log(`model: ${provider.llm.name}`);
});
