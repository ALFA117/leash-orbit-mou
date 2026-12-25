/**
 * The standalone provider's HTTP and WebSocket server. Anyone may open a paid
 * stream, but only this machine may list channels or close them.
 *
 * Every connection is untrusted, so each is small and they are few: a WebSocket
 * message is at most 64 KiB (an open with a 20,000-character conversation fits),
 * at most 64 sockets are open at once and 8 per address, one address may open only
 * so many a minute, and a socket that holds a slot without using it is closed: no
 * "open" within 10 s, or no answer to a ping within 30 s.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type WebSocket, WebSocketServer } from "ws";
import { announceHeaders } from "../lib/announce.ts";
import { sameSite } from "../lib/same-site.ts";
import type { Provider } from "./provider.ts";

/** Largest WebSocket message accepted. A larger one closes the socket with code 1009. */
export const MAX_MESSAGE_BYTES = 64 * 1024;

export interface ProviderServerOptions {
  /** Names the local routes answer to, as for `sameSite`. Default 127.0.0.1: only this machine's own names. */
  bindHost?: string;
  /** Sockets open at once. Default 64. */
  maxSockets?: number;
  /** Sockets open at once from one address. Default 8. */
  socketsPerAddress?: number;
  /** New sockets per address per minute. Default 120. */
  opensPerMinute?: number;
  /** A socket must send its first message within this many ms. Default 10,000. */
  helloMs?: number;
  /** Every socket is pinged this often, and closed if it did not answer the last ping. Default 30,000. */
  pingMs?: number;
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
  const perAddress = o.socketsPerAddress ?? 8;
  const helloMs = o.helloMs ?? 10_000;
  const pingMs = o.pingMs ?? 30_000;
  const opens = new RateLimit(o.opensPerMinute ?? 120);
  /** Sockets open now, per remote address. */
  const held = new Map<string, number>();
  const addressOf = (req: IncomingMessage) => req.socket.remoteAddress ?? "?";
  const http = createServer(async (req, res) => {
    const port = (http.address() as AddressInfo).port;
    if (!isLocal(req.socket.remoteAddress) || !sameSite(req.headers, port, o.bindHost)) return void res.writeHead(403).end();
    try {
      // Inside the try: an address such as "//" is not a URL, and an error here would end the process.
      const url = new URL(req.url ?? "/", "http://x");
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
  // No cap on plain HTTP connections, so idle ones can never lock the owner out of /close.
  // Instead a connection that is slow to send its request is dropped.
  http.headersTimeout = 10_000;
  http.requestTimeout = 30_000;
  const wss = new WebSocketServer({
    server: http,
    maxPayload: MAX_MESSAGE_BYTES,
    verifyClient: (info: { req: IncomingMessage }, done: (ok: boolean, code?: number, message?: string) => void) => {
      const ip = addressOf(info.req);
      // A web page open on this machine must not take the slots Pepe needs. Agents send no Origin.
      if (info.req.headers.origin !== undefined && isLocal(ip) && !sameSite(info.req.headers, (http.address() as AddressInfo).port, o.bindHost)) return done(false, 403, "web pages of other sites may not connect");
      if (wss.clients.size >= maxSockets) return done(false, 503, "the provider is busy, try again soon");
      if ((held.get(ip) ?? 0) >= perAddress) return done(false, 429, "too many open connections from this address");
      if (!opens.allow(ip)) return done(false, 429, "too many connections from this address");
      done(true);
    },
  });
  // Pepe reads these before it locks a deposit.
  wss.on("headers", (headers) => void headers.push(...announceHeaders(provider)));
  /** Closes the socket, and cuts it off if the peer does not answer the close. */
  const drop = (ws: WebSocket, code: number, reason: string) => {
    ws.close(code, reason);
    setTimeout(() => ws.terminate(), 1_000).unref();
  };
  const alive = new WeakMap<WebSocket, boolean>();
  wss.on("connection", (ws, req) => {
    const ip = addressOf(req);
    const count = (held.get(ip) ?? 0) + 1;
    held.set(ip, count);
    ws.once("close", () => {
      const left = (held.get(ip) ?? 1) - 1;
      if (left > 0) held.set(ip, left);
      else held.delete(ip);
    });
    // Two upgrades from one address can pass verifyClient together: the count here is exact.
    if (count > perAddress || wss.clients.size > maxSockets) return drop(ws, 1013, "too many connections");
    const hello = setTimeout(() => drop(ws, 1008, "no open message in time"), helloMs);
    hello.unref();
    ws.once("message", () => clearTimeout(hello));
    ws.once("close", () => clearTimeout(hello));
    alive.set(ws, true);
    ws.on("pong", () => alive.set(ws, true));
    provider.handle(ws);
  });
  const pinger = setInterval(() => {
    for (const ws of wss.clients) {
      if (!alive.get(ws)) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, pingMs);
  pinger.unref();
  http.on("close", () => clearInterval(pinger));
  return http;
}
