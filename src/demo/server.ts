/**
 * `pnpm demo`: one process with the provider (WebSocket), Pepe, and a web page
 * at http://localhost:8787 that streams paid tokens and fires the attacks.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Address, xdr } from "@stellar/stellar-sdk";
import { WebSocketServer } from "ws";
import { ROOT } from "../lib/config.ts";
import { loadActors } from "../lib/actors.ts";
import { readChannel } from "../lib/channel.ts";
import { Provider } from "../provider/provider.ts";
import { Pepe } from "../agent/pepe.ts";
import { ATTACKS } from "./attacks.ts";

const PORT = Number(process.env.PORT ?? 8787);
// The demo signs with Pepe's keys, so it only listens on this machine unless HOST says otherwise.
const HOST = process.env.HOST ?? "127.0.0.1";
const LOCAL_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`]);
/** Blocks other websites (CSRF) and DNS rebinding: the Host must be local and any Origin must be this page. */
function sameSite(req: { headers: Record<string, string | string[] | undefined> }): boolean {
  const host = String(req.headers.host ?? "");
  if (HOST === "127.0.0.1" && !LOCAL_HOSTS.has(host)) return false;
  const origin = req.headers.origin;
  return origin === undefined || origin === `http://${host}`;
}
const a = loadActors();
const pepe = new Pepe(a);
const stats = { vouchersSigned: 0, vouchersVerified: 0, tokensPaid: 0, signMsTotal: 0 };
const txs: { label: string; hash: string; at: string }[] = [];
const provider = new Provider(a.dep, a.provider, {
  onVoucher: () => stats.vouchersVerified++,
});
// Every provider the owner approved gets its own WebSocket path. One daily budget covers them all.
const providers = [
  { id: "a", label: "Provider A", path: "/", p: provider },
  ...(a.provider2 ? [{ id: "b", label: "Provider B", path: "/b", p: new Provider(a.dep, a.provider2, { onVoucher: () => stats.vouchersVerified++ }, provider.llm) }] : []),
];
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
      return { id: x.id, label: x.label, address: x.p.address, channel: pc?.channel ?? null, open: !!st && st.closeEffectiveAt === undefined && st.balance > 0n, paid: pc?.signed ?? "0" };
    }),
  );
  return {
    dep: a.dep,
    providers: list,
    llm: provider.llm.name,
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
  "/ambient.js": ["web/ambient.js", "text/javascript; charset=utf-8"],
  "/icon.svg": ["web/icon.svg", "image/svg+xml"],
  "/apple-icon.png": ["web/apple-icon.png", "image/png"],
  "/og.png": ["web/og.png", "image/png"],
  "/manifest.webmanifest": ["web/manifest.webmanifest", "application/manifest+json"],
  "/robots.txt": ["web/robots.txt", "text/plain; charset=utf-8"],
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
      if (busy) return json(res, 409, { error: "busy" });
      busy = true;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      const emit = (event: string, data: unknown) =>
        res.write(`event: ${event}\ndata: ${JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}\n\n`);
      try {
        const prompt = (url.searchParams.get("prompt") || "What is a payment channel?").slice(0, 500);
        const maxTokens = Math.min(Number(url.searchParams.get("max") ?? 300), 1500);
        const prov = pick(url);
        const before = pepe.current(prov.p.address)?.openTx;
        const c = await pepe.ensureChannel(5_000_000n, prov.p.address, (s) => emit("info", s));
        if (c.openTx !== before) recordTx(`Pepe opens a channel to ${prov.label} (through channel-guard)`, c.openTx);
        const r = await pepe.ask(`ws://localhost:${PORT}${prov.path}`, c, prompt, maxTokens, {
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
        emit("error", (e as Error).message);
      } finally {
        busy = false;
        res.end();
      }
    } else if (req.method === "POST" && url.pathname.startsWith("/api/attack/")) {
      const atk = ATTACKS.find((x) => x.id === url.pathname.split("/").pop());
      if (!atk) return json(res, 404, { error: "unknown attack" });
      const c = await pepe.ensureChannel(5_000_000n);
      json(res, 200, await atk.run(a, { channel: c.channel, commitmentSecretHex: c.commitmentSecretHex, providerUrl: `ws://localhost:${PORT}` }));
    } else if (req.method === "GET" && url.pathname === "/api/reclaim") {
      // Server-sent events: info, done, error. Takes about a minute (the refund waiting period).
      if (busy) return json(res, 409, { error: "busy" });
      busy = true;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      const emit = (event: string, data: unknown) =>
        res.write(`event: ${event}\ndata: ${JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}\n\n`);
      try {
        const r = await pepe.reclaim((s) => emit("info", s), pick(url).p.address);
        if (r.closeTx) recordTx("Pepe starts the close alone (provider gone)", r.closeTx);
        recordTx("Pepe takes the rest back after the waiting period", r.refundTx);
        emit("done", r);
      } catch (e) {
        emit("error", (e as Error).message);
      } finally {
        busy = false;
        res.end();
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
