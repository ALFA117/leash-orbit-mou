/**
 * The demo server signs with Pepe's keys, so it answers only its own page.
 * Bound to 127.0.0.1, the Host header must be a local name (blocks DNS
 * rebinding), and any Origin must be this same page (blocks CSRF from other sites).
 * Some cross-site requests carry no Origin at all, such as an <img> pointing at a GET
 * route, so the browser's Sec-Fetch-Site must also say the request came from this page.
 * Tools like curl send neither header and are let through: they already run on this machine.
 */
export function sameSite(headers: Record<string, string | string[] | undefined>, port: number, bindHost = "127.0.0.1"): boolean {
  const host = String(headers.host ?? "");
  const local = new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);
  if (bindHost === "127.0.0.1" && !local.has(host)) return false;
  const fetchSite = headers["sec-fetch-site"];
  if (fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none") return false;
  const origin = headers.origin;
  return origin === undefined || origin === `http://${host}`;
}
