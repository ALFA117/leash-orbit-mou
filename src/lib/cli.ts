/**
 * Shared by the command-line entry points (pnpm agent, attacks, injection, reclaim, predict-channel,
 * the owner's commands): where the provider is, a quick check that it answers, and one named line
 * per known error instead of a raw stack trace. VERBOSE=1 also prints the stack.
 */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { StrKey } from "@stellar/stellar-sdk";
import WebSocket from "ws";
import { type Announcement, readAnnouncement } from "./announce.ts";
import { explain } from "./explain.ts";
import { printable } from "./protocol.ts";

/** PROVIDER_URL, or the demo's own port: ws://localhost:${PORT:-8787}. */
export function providerUrl(env: Record<string, string | undefined> = process.env): string {
  return env.PROVIDER_URL || `ws://localhost:${env.PORT || 8787}`;
}

/**
 * PROVIDER_ADDRESS: who Pepe pays (G...). Unset or empty: undefined, which means the deployment's provider.
 * The value is not repeated in the error: a secret key pasted here by mistake must not reach a log.
 */
export function providerAddress(env: Record<string, string | undefined> = process.env): string | undefined {
  const v = env.PROVIDER_ADDRESS?.trim();
  if (!v) return undefined;
  if (!StrKey.isValidEd25519PublicKey(v)) throw new Error("PROVIDER_ADDRESS is not a valid Stellar address (G..., 56 characters)");
  return v;
}

/** The port in the variable `name`. Unset or empty: `fallback`. 0 means any free port. */
export function portFromEnv(name: string, fallback: number, env: Record<string, string | undefined> = process.env): number {
  const v = env[name]?.trim();
  if (!v) return fallback;
  if (!/^\d{1,5}$/.test(v) || Number(v) > 65_535) throw new Error(`${name} "${v}" must be a port number, at most 65535`);
  return Number(v);
}

/**
 * Listens, or prints `<name>: <one line>` and exits 1 (the port is taken, or HOST is not this machine's).
 * The handler goes first: a WebSocketServer on the same server repeats its errors, and would throw.
 * `ready` gets the port it listens on, which the system chose if `port` is 0.
 */
export function listenOrExit(name: string, server: Server, port: number, host: string, variable: string, ready: (port: number) => void): void {
  const failed = (e: NodeJS.ErrnoException) => {
    const why = e.code === "EADDRINUSE" ? `port ${port} is already in use: stop the other process, or set ${variable} to a free port` : describeError(e);
    console.error(printable(`${name}: ${why}`));
    verboseStack(e);
    process.exit(1);
  };
  server.prependOnceListener("error", failed);
  server.listen(port, host, () => {
    server.off("error", failed);
    ready((server.address() as AddressInfo).port);
  });
}

/** Nothing answers at the provider's address. Raised before any channel is opened. */
export class ProviderDownError extends Error {
  constructor(
    readonly url: string,
    readonly reason: string,
  ) {
    super(`no provider at ${url}; is ./scripts/run.sh running? if you changed PORT, set PROVIDER_URL (${reason})`);
  }
}

/** Something answers at the provider's address, but it refused the WebSocket (busy, wrong path, not a provider). */
export class ProviderRefusedError extends Error {
  constructor(
    readonly url: string,
    reason: string,
  ) {
    super(`the provider at ${url} refused the connection: ${reason}`);
  }
}

/** PROVIDER_URL is not a URL the WebSocket client can open (no ws:// or wss://, a typo). Raised before any channel is opened. */
export class ProviderUrlError extends Error {
  constructor(
    readonly url: string,
    reason: string,
  ) {
    super(`PROVIDER_URL is not a ws:// or wss:// URL: ${url} (${reason})`);
  }
}

/** The errors the provider check raises: each one is a full sentence, with no stack worth showing. */
const isProviderError = (e: unknown) => e instanceof ProviderDownError || e instanceof ProviderRefusedError || e instanceof ProviderUrlError;

/** Codes that mean nobody listens at that address (or the name does not resolve). */
const DOWN = new Set(["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "EADDRNOTAVAIL"]);

/**
 * Opens a WebSocket to the provider and closes it as soon as the handshake succeeds. It sends no
 * message, so the provider serves nothing and nothing is signed. Resolves with what the provider
 * announced in the handshake's headers (see announce.ts: a hint, empty for older ones). Rejects with ProviderDownError
 * when nothing answers within `timeoutMs`, and with ProviderRefusedError when the server refuses
 * the upgrade.
 */
export function checkProvider(url: string, timeoutMs = 3_000): Promise<Announcement> {
  return new Promise((resolve, reject) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(url, { handshakeTimeout: timeoutMs });
    } catch (e) {
      reject(new ProviderUrlError(url, (e as Error).message));
      return;
    }
    let done = false;
    let said: Announcement = {};
    const end = (err?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ws.removeAllListeners();
      ws.on("error", () => {});
      if (err) ws.terminate();
      else ws.close();
      if (err) reject(err);
      else resolve(said);
    };
    const timer = setTimeout(() => end(new ProviderDownError(url, `no answer in ${timeoutMs} ms`)), timeoutMs);
    timer.unref();
    ws.on("upgrade", (res) => {
      said = readAnnouncement(res.headers);
    });
    ws.on("open", () => end());
    ws.on("unexpected-response", (_req, res) => end(new ProviderRefusedError(url, `HTTP ${res.statusCode}${res.statusMessage ? ` ${res.statusMessage}` : ""}`)));
    ws.on("error", (e: Error & { code?: string }) => {
      const code = errorCode(e);
      if (code && DOWN.has(code)) end(new ProviderDownError(url, code));
      else if (/handshake/i.test(e.message)) end(new ProviderDownError(url, e.message));
      else end(new ProviderRefusedError(url, e.message));
    });
  });
}

/**
 * The error's code, else the first code inside an AggregateError (Node's connect tries IPv4 and
 * IPv6), else the code of its cause: fetch, which the Stellar RPC client uses, fails with
 * TypeError('fetch failed') and keeps ECONNREFUSED or ENOTFOUND in `cause`.
 */
export function errorCode(e: unknown, depth = 0): string | undefined {
  if (!e || typeof e !== "object" || depth > 5) return undefined;
  const x = e as { code?: unknown; errors?: unknown[]; cause?: unknown };
  if (typeof x.code === "string" && x.code) return x.code;
  if (Array.isArray(x.errors)) {
    for (const inner of x.errors) {
      const code = errorCode(inner, depth + 1);
      if (code) return code;
    }
  }
  return errorCode(x.cause, depth + 1);
}

/**
 * The server a failed request went to, as an origin only (a path or query may carry an API key).
 * The Stellar SDK's HTTP client (feaxios) turns a network failure into an AxiosError('fetch failed')
 * and drops the cause, so the server is the one clue left.
 */
function unreachedOrigin(e: unknown): string | undefined {
  const x = e as { isAxiosError?: boolean; response?: unknown; config?: { url?: string; baseURL?: string } };
  if (!x?.isAxiosError || x.response || !x.config?.url) return undefined;
  try {
    return new URL(x.config.url, x.config.baseURL).origin;
  } catch {
    return undefined;
  }
}

/** A message that is safe to print on one line, also for an AggregateError, whose own message is often empty. */
function oneLine(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  const code = errorCode(e);
  let first = (msg.split("\n").find((l) => l.trim()) ?? "").trim();
  const origin = code ? undefined : unreachedOrigin(e);
  if (first && origin) first = `${first}: could not reach ${origin}`;
  if (first) return code && !first.includes(code) ? `${first} (${code})` : first;
  return code ?? (e instanceof Error ? e.name : "unknown error");
}

/**
 * One line that names the error. A refusal by the contracts reads as in the attack harness,
 * for example `refused: channel-guard #4114 Frozen`. `guard` is the channel-guard contract id,
 * when known, so its codes get their names.
 */
export function describeError(e: unknown, guard = ""): string {
  if (isProviderError(e)) return (e as Error).message;
  const x = explain(e, guard);
  if (x.by === "client") return oneLine(e);
  const named = /^(channel-guard|pepe-account) #/.test(x.by);
  return named ? `refused: ${x.by}` : `refused: ${x.by}: ${x.detail}`;
}

export interface CliIo {
  error: (line: string) => void;
  exit: (code: number) => unknown;
  verbose: boolean;
}

const realIo = (): CliIo => ({ error: (l) => console.error(l), exit: (c) => process.exit(c), verbose: process.env.VERBOSE === "1" });

/**
 * Runs a command's body. A number it returns is the exit code, and the process exits with it. When
 * it returns nothing, the process ends on its own once its output is written (exit code 0). An error
 * prints `<name>: <one line>` and exits with `failCode` (1). VERBOSE=1 prints the stack after that
 * line. `guard` names channel-guard's codes; it is read only if an error happens.
 */
export async function runCli(name: string, main: () => Promise<unknown>, opts: { guard?: () => string | undefined; failCode?: number; io?: CliIo } = {}): Promise<void> {
  const io = opts.io ?? realIo();
  let code: unknown;
  try {
    code = await main();
  } catch (e) {
    let guard = "";
    try {
      guard = opts.guard?.() ?? "";
    } catch {
      // No deployment file: codes stay numbers.
    }
    io.error(printable(`${name}: ${describeError(e, guard)}`));
    if (io.verbose) io.error(e instanceof Error && e.stack ? e.stack : String(e));
    else if (!isProviderError(e)) io.error("(VERBOSE=1 shows the full error)");
    code = opts.failCode ?? 1;
  }
  if (typeof code === "number") io.exit(code);
}

/** What `load` returns. If it throws (a missing key), prints `<name>: <one line>` and exits 1. For scripts that do not use runCli. */
export function loadOrExit<T>(name: string, load: () => T): T {
  try {
    return load();
  } catch (e) {
    console.error(printable(`${name}: ${describeError(e)}`));
    verboseStack(e);
    process.exit(1);
  }
}

/** With VERBOSE=1, prints the error's stack after the named line a command already printed. */
export function verboseStack(e: unknown, env: Record<string, string | undefined> = process.env): void {
  if (env.VERBOSE === "1") console.error(e instanceof Error && e.stack ? e.stack : String(e));
}
