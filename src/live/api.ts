/**
 * Vercel function behind the landing's "Try to break it" box: GET /api/try?action=open&to=random&usdc=0.1&wait=12.
 * Holds no secret of ours: it signs with public Pepe's published key and only simulates.
 * It reads deployments/public-pepe.json and nothing else, so a redeploy of the main demo never changes it.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import publicPepe from "../../deployments/public-pepe.json" with { type: "json" };
import { type Attempt, parseTry, tryPay, type PublicPepe, type TryRequest } from "./try.ts";

/** The public testnet RPC is shared, so each visitor gets a few tries a minute. Only requests that parse count. */
export const TRIES_PER_MINUTE = 30;

type Request = IncomingMessage & { query?: Record<string, unknown> };

/** The handler for one public Pepe. Best effort per warm instance: Vercel may run several. Tests pass their own `attempt`. */
export function tryHandler(pub: PublicPepe, attempt?: Attempt) {
  const seen = new Map<string, number[]>();
  /** Counts one try. Returns 0 when it may run, else the seconds until the oldest try leaves the minute. */
  const waitFor = (ip: string): number => {
    const now = Date.now();
    const recent = (seen.get(ip) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= TRIES_PER_MINUTE) {
      seen.set(ip, recent);
      return Math.max(1, Math.ceil((recent[0]! + 60_000 - now) / 1000));
    }
    recent.push(now);
    seen.set(ip, recent);
    if (seen.size > 5000) seen.clear();
    return 0;
  };

  return async function handler(req: Request, res: ServerResponse): Promise<void> {
    const reply = (status: number, body: unknown) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("cache-control", "no-store");
      res.end(JSON.stringify(body));
    };
    if (req.method !== "GET") return reply(405, { error: "use GET" });
    let q: TryRequest;
    try {
      q = parseTry(req.query ?? Object.fromEntries(new URL(req.url ?? "/", "http://x").searchParams));
    } catch (e) {
      return reply(400, { error: (e as Error).message });
    }
    // Only a request that parses reaches testnet, so only those count against the limit.
    const ip = String(req.headers["x-forwarded-for"] ?? "").split(",")[0]?.trim() || "?";
    const wait = waitFor(ip);
    if (wait > 0) {
      res.setHeader("retry-after", String(wait));
      return reply(429, { error: `${TRIES_PER_MINUTE} tries a minute, please: the testnet RPC is shared. Try again in ${wait} s.`, retryAfter: wait });
    }
    try {
      reply(200, await tryPay(pub, q, attempt));
    } catch (e) {
      // No verdict: the RPC did not answer, or answered with something other than the leash.
      const why = String((e as { message?: unknown } | undefined)?.message ?? e).split("\n")[0];
      reply(502, { error: `testnet did not answer: ${why}` });
    }
  };
}

export default tryHandler(publicPepe as PublicPepe);
