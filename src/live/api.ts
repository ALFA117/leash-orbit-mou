/**
 * Vercel function behind the landing's "Try to break it" box.
 *   GET  /api/try?action=open&to=random&usdc=0.1&wait=12            simulates, never sends
 *   POST /api/try?action=transfer&to=<merchant>&usdc=0.01&send=real  sends for real, within the caps of tryReal
 *        (with the header "x-leash-send: real")
 * Only a POST that says send=real and carries that header can spend. Loading a page or following a link never does,
 * and another website cannot either: a custom header makes the browser ask first (a CORS preflight), and this
 * function never says yes to one. A browser request marked cross-site is refused too.
 * Holds no secret of ours: it signs with public Pepe's published key.
 * It reads deployments/public-pepe.json and nothing else, so a redeploy of the main demo never changes it.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import publicPepe from "../../deployments/public-pepe.json" with { type: "json" };
import { type Attempt, parseTry, type PublicPepe, type RealOptions, type TryRequest, tryPay, tryReal, UnclearSend } from "./try.ts";

/** The public testnet RPC is shared, so each visitor gets a few tries a minute. Only requests that parse count. */
export const TRIES_PER_MINUTE = 30;
/** Real sends have their own, smaller limit, so one visitor cannot use up the day's real sends in a minute. */
export const REAL_SENDS_PER_MINUTE = 2;
/** The header a real send must carry. */
export const REAL_HEADER = "x-leash-send";

type Request = IncomingMessage & { query?: Record<string, unknown> };

/** The handler for one public Pepe. Best effort per warm instance: Vercel may run several. Tests pass their own `attempt` and `real`. */
export function tryHandler(pub: PublicPepe, attempt?: Attempt, real: RealOptions = {}) {
  /** Counts one try. Returns 0 when it may run, else the seconds until the oldest try leaves the minute. */
  const limiter = (perMinute: number) => {
    const seen = new Map<string, number[]>();
    return (ip: string): number => {
      const now = Date.now();
      const recent = (seen.get(ip) ?? []).filter((t) => now - t < 60_000);
      if (recent.length >= perMinute) {
        seen.set(ip, recent);
        return Math.max(1, Math.ceil((recent[0]! + 60_000 - now) / 1000));
      }
      recent.push(now);
      seen.set(ip, recent);
      if (seen.size > 5000) seen.clear();
      return 0;
    };
  };
  const waitFor = limiter(TRIES_PER_MINUTE);
  const waitForReal = limiter(REAL_SENDS_PER_MINUTE);

  return async function handler(req: Request, res: ServerResponse): Promise<void> {
    const reply = (status: number, body: unknown) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("cache-control", "no-store");
      res.end(JSON.stringify(body));
    };
    const query = req.query ?? Object.fromEntries(new URL(req.url ?? "/", "http://x").searchParams);
    // A real send needs all three: POST, send=real, and the header (checked next). Anything else only simulates.
    const sendReal = req.method === "POST" && query.send === "real";
    if (req.method !== "GET" && !sendReal) return reply(405, { error: "use GET to simulate, or POST with send=real to send for real" });
    if (sendReal && (req.headers[REAL_HEADER] !== "real" || req.headers["sec-fetch-site"] === "cross-site")) {
      return reply(403, { error: `a real send must come from the try box itself, with the header ${REAL_HEADER}: real` });
    }
    let q: TryRequest;
    try {
      q = parseTry(query);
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
    const waitReal = sendReal ? waitForReal(ip) : 0;
    if (waitReal > 0) {
      res.setHeader("retry-after", String(waitReal));
      return reply(429, { error: `${REAL_SENDS_PER_MINUTE} real sends a minute, please, so the day's real sends last. Try again in ${waitReal} s.`, retryAfter: waitReal });
    }
    try {
      reply(200, sendReal ? await tryReal(pub, q, { simulate: attempt, ...real }) : await tryPay(pub, q, attempt));
    } catch (e) {
      // No verdict: the RPC did not answer, or answered with something other than the leash.
      const why = String((e as { message?: unknown } | undefined)?.message ?? e).split("\n")[0];
      if (sendReal) {
        // Only a transaction that was handed to the network can be unclear, and that one has a hash.
        if (e instanceof UnclearSend) return reply(502, { error: `the real send got no clear answer from testnet: ${why}`, real: true, hash: e.hash, link: e.link });
        return reply(502, { error: `testnet did not answer (${why}), so nothing was sent`, real: true, notSent: true });
      }
      reply(502, { error: `testnet did not answer: ${why}` });
    }
  };
}

export default tryHandler(publicPepe as PublicPepe);
