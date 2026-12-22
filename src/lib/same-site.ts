/**
 * The demo server signs with Pepe's keys, so it answers only its own page.
 *
 * The Host header must name this machine, whatever address the server is bound
 * to (blocks DNS rebinding): localhost, 127.0.0.1, [::1], the bound address, every
 * address of this machine when bound to all of them (0.0.0.0 or ::), and the
 * names in ALLOWED_HOSTS (comma-separated, such as `my-mac.local` or `demo.lan:8787`).
 * An Origin, when sent, must be this same page (blocks CSRF from other sites).
 * Some cross-site requests carry no Origin at all, such as an <img> pointing at a GET
 * route, so the browser's Sec-Fetch-Site must also say the request came from this page.
 * Tools like curl send neither header and are let through: they already reach the machine.
 */
import { networkInterfaces } from "node:os";

export interface SameSiteOptions {
  /** Extra host names, comma-separated, with or without a port. Default: the ALLOWED_HOSTS variable. */
  allowedHosts?: string;
  /** This machine's addresses, used when bound to all of them. Default: os.networkInterfaces(). */
  interfaces?: ReturnType<typeof networkInterfaces>;
}

const ALL_INTERFACES = new Set(["0.0.0.0", "::", "[::]"]);

/** IPv6 addresses appear in brackets in a Host header; a zone id (fe80::1%en0) never does. */
const asHostName = (address: string) => (address.includes(":") && !address.startsWith("[") ? `[${address.split("%")[0]}]` : address).toLowerCase();

/** Every `name:port` the server answers to. */
export function allowedHosts(port: number, bindHost = "127.0.0.1", o: SameSiteOptions = {}): Set<string> {
  const names = ["localhost", "127.0.0.1", "[::1]"];
  if (ALL_INTERFACES.has(bindHost)) {
    for (const list of Object.values(o.interfaces ?? networkInterfaces())) for (const i of list ?? []) names.push(asHostName(i.address));
  } else names.push(asHostName(bindHost));
  const out = new Set<string>();
  const add = (name: string) => {
    out.add(`${name}:${port}`);
    // Browsers leave the default port out of the Host header.
    if (port === 80) out.add(name);
  };
  names.forEach(add);
  for (const entry of (o.allowedHosts ?? process.env.ALLOWED_HOSTS ?? "").split(",")) {
    const h = entry.trim().toLowerCase();
    if (/^(\[[^\]]+\]|[^:[\]]+):\d+$/.test(h)) out.add(h);
    else if (h) add(asHostName(h));
  }
  return out;
}

export function sameSite(headers: Record<string, string | string[] | undefined>, port: number, bindHost = "127.0.0.1", o: SameSiteOptions = {}): boolean {
  const host = String(headers.host ?? "").toLowerCase();
  if (!allowedHosts(port, bindHost, o).has(host)) return false;
  const fetchSite = headers["sec-fetch-site"];
  if (fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none") return false;
  const origin = headers.origin;
  return origin === undefined || String(origin).toLowerCase() === `http://${host}`;
}
