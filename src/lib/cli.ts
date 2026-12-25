/**
 * Shared by the command-line entry points (pnpm agent, attacks, injection, reclaim, predict-channel,
 * the owner's commands): where the provider is, a quick check that it answers, and one named line
 * per known error instead of a raw stack trace. VERBOSE=1 also prints the stack.
 */
import WebSocket from "ws";
import { explain } from "./explain.ts";

/** PROVIDER_URL, or the demo's own port: ws://localhost:${PORT:-8787}. */
export function providerUrl(env: Record<string, string | undefined> = process.env): string {
  return env.PROVIDER_URL || `ws://localhost:${env.PORT || 8787}`;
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

/** Codes that mean nobody listens at that address (or the name does not resolve). */
const DOWN = new Set(["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "EADDRNOTAVAIL"]);

/**
 * Opens a WebSocket to the provider and closes it as soon as the handshake succeeds. It sends no
 * message, so the provider serves nothing and nothing is signed. Rejects with ProviderDownError
 * when nothing answers within `timeoutMs`, and with ProviderRefusedError when the server refuses
 * the upgrade.
 */
export function checkProvider(url: string, timeoutMs = 3_000): Promise<void> {
  return new Promise((resolve, reject) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(url, { handshakeTimeout: timeoutMs });
    } catch (e) {
      reject(new ProviderDownError(url, (e as Error).message));
      return;
    }
    let done = false;
    const end = (err?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ws.removeAllListeners();
      ws.on("error", () => {});
      if (err) ws.terminate();
      else ws.close();
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => end(new ProviderDownError(url, `no answer in ${timeoutMs} ms`)), timeoutMs);
    timer.unref();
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

/** The error's code, or the first code inside an AggregateError (Node's connect tries IPv4 and IPv6). */
function errorCode(e: unknown): string | undefined {
  const x = e as { code?: string; errors?: unknown[] };
  if (x?.code) return x.code;
  if (Array.isArray(x?.errors)) for (const inner of x.errors) if ((inner as { code?: string })?.code) return (inner as { code: string }).code;
  return undefined;
}

/** A message that is safe to print on one line, also for an AggregateError, whose own message is often empty. */
function oneLine(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  const code = errorCode(e);
  const first = (msg.split("\n").find((l) => l.trim()) ?? "").trim();
  if (first) return code && !first.includes(code) ? `${first} (${code})` : first;
  return code ?? (e instanceof Error ? e.name : "unknown error");
}

/**
 * One line that names the error. A refusal by the contracts reads as in the attack harness,
 * for example `refused: channel-guard #4114 Frozen`. `guard` is the channel-guard contract id,
 * when known, so its codes get their names.
 */
export function describeError(e: unknown, guard = ""): string {
  if (e instanceof ProviderDownError || e instanceof ProviderRefusedError) return e.message;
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
    io.error(`${name}: ${describeError(e, guard)}`);
    if (io.verbose) io.error(e instanceof Error && e.stack ? e.stack : String(e));
    else if (!(e instanceof ProviderDownError || e instanceof ProviderRefusedError)) io.error("(VERBOSE=1 shows the full error)");
    code = opts.failCode ?? 1;
  }
  if (typeof code === "number") io.exit(code);
}

/** With VERBOSE=1, prints the error's stack after the named line a command already printed. */
export function verboseStack(e: unknown, env: Record<string, string | undefined> = process.env): void {
  if (env.VERBOSE === "1") console.error(e instanceof Error && e.stack ? e.stack : String(e));
}
