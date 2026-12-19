/**
 * Vercel function behind the landing's "Try to break it" box: GET /api/try?action=open&to=random&usdc=0.1&wait=12.
 * Holds no secret of ours: it signs with public Pepe's published key and only simulates.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import base from "../../deployments/testnet.json" with { type: "json" };
import pub from "../../deployments/public-pepe.json" with { type: "json" };
import type { Deployment } from "../lib/config.ts";
import { parseTry, tryPay, type PublicPepe } from "./try.ts";

const seen = new Map<string, number[]>();
/** Best effort, per warm instance: the public testnet RPC is shared, so keep each visitor to a few tries a minute. */
function tooMany(ip: string): boolean {
  const now = Date.now();
  const recent = (seen.get(ip) ?? []).filter((t) => now - t < 60_000);
  recent.push(now);
  seen.set(ip, recent);
  if (seen.size > 5000) seen.clear();
  return recent.length > 12;
}

export default async function handler(req: IncomingMessage & { query?: Record<string, unknown> }, res: ServerResponse) {
  const reply = (status: number, body: unknown) => {
    res.statusCode = status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify(body));
  };
  if (req.method !== "GET") return reply(405, { error: "use GET" });
  const ip = String(req.headers["x-forwarded-for"] ?? "").split(",")[0]!.trim() || "?";
  if (tooMany(ip)) return reply(429, { error: "a few tries a minute, please: the testnet RPC is shared" });
  let q;
  try {
    q = parseTry(req.query ?? Object.fromEntries(new URL(req.url ?? "/", "http://x").searchParams));
  } catch (e) {
    return reply(400, { error: (e as Error).message });
  }
  try {
    reply(200, await tryPay(base as Deployment, pub as PublicPepe, q));
  } catch (e) {
    reply(502, { error: `testnet did not answer: ${(e as Error).message.split("\n")[0]}` });
  }
}
