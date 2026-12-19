/**
 * The standalone provider's HTTP and WebSocket server. Anyone may open a paid
 * stream, but only this machine may list channels or close them.
 *
 * Every connection is untrusted, so each is small and they are few: a WebSocket
 * message is at most 64 KiB (an open with a 20,000-character conversation fits),
 * at most 64 sockets are open at once, and one address may open only so many a minute.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { sameSite } from "../lib/same-site.ts";
import type { Provider } from "./provider.ts";

/** Largest WebSocket message accepted. A larger one closes the socket with code 1009. */
export const MAX_MESSAGE_BYTES = 64 * 1024;

export interface ProviderServerOptions {
  /** Names the local routes answer to, as for `sameSite`. Default 127.0.0.1: only this machine's own names. */
  bindHost?: string;
  /** Sockets open at once. Default 64. */
  maxSockets?: number;
  /** New sockets per address per minute. Default 120. */
  opensPerMinute?: number;
}

/** At most `limit` events per key in any `windowMs`. Forgets everyone when it tracks too many keys. */
export class RateLimit {
  private readonly seen = new Map<string, number[]>();

  constructor(
    readonly limit: number,
    readonly windowMs = 60_000,
    private readonly maxKeys = 10_000,
  ) {}

  allow(key: string, now = Date.now()): boolean {
    const recent = (this.seen.get(key) ?? []).filter((t) => now - t < this.windowMs);
    const ok = recent.length < this.limit;
    if (ok) recent.push(now);
    if (!this.seen.has(key) && this.seen.size >= this.maxKeys) this.seen.clear();
    this.seen.set(key, recent);
    return ok;
  }
}

const isLocal = (ip?: string) => ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";

export function createProviderServer(provider: Provider, o: ProviderServerOptions = {}): Server {
  const maxSockets = o.maxSockets ?? 64;
  const opens = new RateLimit(o.opensPerMinute ?? 120);
  const http = createServer(async (req, res) => {
    const port = (http.address() as AddressInfo).port;
    if (!isLocal(req.socket.remoteAddress) || !sameSite(req.headers, port, o.bindHost)) return void res.writeHead(403).end();
    const url = new URL(req.url ?? "/", "http://x");
    try {
      if (req.method === "GET" && url.pathname === "/channels") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(provider.channels()));
      } else if (req.method === "POST" && url.pathname === "/close") {
        const tx = await provider.close(url.searchParams.get("channel") ?? "");
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(tx));
      } else res.writeHead(404).end();
    } catch (e) {
      res.writeHead(400).end((e as Error).message);
    }
  });
  // Connections that never become a WebSocket count too, so a flood of them cannot pile up.
  http.maxConnections = maxSockets + 16;
  const wss = new WebSocketServer({
    server: http,
    maxPayload: MAX_MESSAGE_BYTES,
    verifyClient: (info: { req: IncomingMessage }, done: (ok: boolean, code?: number, message?: string) => void) => {
      if (wss.clients.size >= maxSockets) return done(false, 503, "the provider is busy, try again soon");
      if (!opens.allow(info.req.socket.remoteAddress ?? "?")) return done(false, 429, "too many connections from this address");
      done(true);
    },
  });
  wss.on("connection", (ws) => provider.handle(ws));
  return http;
}
