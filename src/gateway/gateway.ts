/**
 * An OpenAI-style API that pays per token on Stellar. Any app that lets you set
 * the API's base URL can use it without code changes: each answer is paid by
 * Pepe through its payment channel, inside channel-guard's limits.
 *
 *   GET  /v1/models
 *   POST /v1/chat/completions   (streaming or not)
 *   GET  /leash                 what this gateway has paid since it started
 *
 * It spends Pepe's money, so it answers only this machine, refuses other web
 * pages (Host and Origin checks), and can require a key. What it does not
 * support (tools, images, several answers) is refused, never silently ignored.
 */
import { randomUUID, createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { CancelledError, PartlyPaidError, type AskResult, type Pepe } from "../agent/pepe.ts";
import type { Announcement } from "../lib/announce.ts";
import { MAX_PROMPT_CHARS, type ChatMessage } from "../lib/protocol.ts";
import { sameSite } from "../lib/same-site.ts";

/** Pays for one answer. Streams its text through `onText`. */
export type Pay = (messages: ChatMessage[], maxTokens: number, onText: (text: string) => void, signal: AbortSignal) => Promise<AskResult>;

/** For this long after a good answer the provider counts as reachable. */
const CHECK_AGAIN_MS = 10_000;

/**
 * Pays through Pepe: makes sure its channel to the provider can cover the answer,
 * then asks. An app that hung up while the channel was being opened or topped up
 * gets nothing sent and nothing signed.
 */
export function payWithPepe(
  pepe: Pick<Pepe, "ensureChannel" | "ask" | "expectedPrice"> & Partial<Pick<Pepe, "expectedInputCost" | "checkAnnounced" | "knowsPrice">>,
  url: string,
  deposit: bigint,
  log: (s: string) => void = () => {},
  /**
   * Fails when no provider answers at the address, and resolves with what it announced, if anything.
   * Asked first, so no money is locked for an answer nobody will give, or at a price Pepe would refuse.
   */
  check: (url: string) => Promise<Announcement | undefined> = async () => undefined,
  /** Who is paid (G...). Default: the deployment's provider. Never taken from what the server announces. */
  provider?: string,
): Pay {
  let answeredAt = -Infinity;
  return async (messages, maxTokens, onText, signal) => {
    // An answer a moment ago shows as much, and each check uses one of the connections the provider allows per minute.
    if (performance.now() - answeredAt > CHECK_AGAIN_MS) {
      const said = await check(url);
      if (said) pepe.checkAnnounced?.(said, provider);
    }
    answeredAt = -Infinity;
    // Enough for the whole answer at the price the provider last asked (Pepe's cap before the first
    // answer), plus the prompt if the provider charges for it. Before that answer, one deposit at most, as in
    // `pnpm agent`: the cap can be far above the real price, and must not add a deposit at every restart.
    const need = BigInt(maxTokens) * pepe.expectedPrice(provider) + (pepe.expectedInputCost?.(messages, provider) ?? 0n);
    const atLeast = pepe.knowsPrice?.(provider) || need < deposit ? need : deposit;
    const c = await pepe.ensureChannel(deposit, provider, log, atLeast);
    if (signal.aborted) throw new CancelledError();
    const r = await pepe.ask(url, c, messages, maxTokens, { onText, signal });
    answeredAt = performance.now();
    return r;
  };
}

export interface GatewayOptions {
  pay: Pay;
  /** If set, requests need `Authorization: Bearer <key>`. */
  apiKey?: string;
  /** Turns a failure into an HTTP status and a message for the app. */
  describe?: (e: unknown) => { status: number; message: string };
  onPaid?: (r: AskResult) => void;
}

export const DEFAULT_MAX_TOKENS = 512;
export const MAX_TOKENS = 2_048;
/** One channel serves one answer at a time; the rest wait their turn, up to here. */
export const MAX_WAITING = 16;
const MAX_BODY_BYTES = 1_000_000;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface ChatRequest {
  messages: ChatMessage[];
  maxTokens: number;
  stream: boolean;
  includeUsage: boolean;
}

/** Options that would change the answer, and that we cannot honour. */
const UNSUPPORTED = ["tools", "functions", "stop", "logprobs", "audio", "modalities"];

/** Checks an OpenAI-style request. Throws an HttpError the app can show. */
export function parseChatRequest(raw: string): ChatRequest {
  let b: Record<string, unknown> | null;
  try {
    b = JSON.parse(raw) as typeof b;
  } catch {
    throw new HttpError(400, "the body is not valid JSON");
  }
  if (!b || typeof b !== "object" || !Array.isArray(b.messages) || b.messages.length === 0) throw new HttpError(400, "`messages` must be a list with at least one message");
  for (const k of UNSUPPORTED) {
    const v = b[k];
    if (v !== undefined && v !== null && v !== false && !(Array.isArray(v) && v.length === 0)) throw new HttpError(400, `\`${k}\` is not supported by this gateway`);
  }
  if (b.n !== undefined && b.n !== null && b.n !== 1) throw new HttpError(400, "only one answer per request (`n` = 1)");
  const format = b.response_format as { type?: unknown } | null | undefined;
  if (format && format.type !== "text") throw new HttpError(400, "`response_format` supports only text");

  const messages = (b.messages as unknown[]).map((m, i): ChatMessage => {
    const { role, content } = (m ?? {}) as { role?: unknown; content?: unknown };
    // "developer" is OpenAI's newer name for "system".
    const r = role === "developer" ? "system" : role;
    if (r !== "system" && r !== "user" && r !== "assistant") throw new HttpError(400, `messages[${i}]: role "${typeof role === "string" ? role : typeof role}" is not supported`);
    if (typeof content === "string") return { role: r, content };
    const parts = Array.isArray(content) ? (content as ({ type?: unknown; text?: unknown } | null)[]) : [];
    if (!parts.length || !parts.every((p) => p?.type === "text" && typeof p.text === "string")) throw new HttpError(400, `messages[${i}]: only text content is supported`);
    return { role: r, content: parts.map((p) => p!.text as string).join("\n") };
  });
  const chars = messages.reduce((n, m) => n + m.content.length, 0);
  if (chars > MAX_PROMPT_CHARS || messages.length > 500) throw new HttpError(400, `the conversation is too long (${chars} characters, the limit is ${MAX_PROMPT_CHARS})`);

  const max = b.max_completion_tokens ?? b.max_tokens ?? DEFAULT_MAX_TOKENS;
  if (!Number.isSafeInteger(max) || (max as number) < 1) throw new HttpError(400, "`max_tokens` must be a positive whole number");
  return {
    messages,
    maxTokens: Math.min(max as number, MAX_TOKENS),
    stream: b.stream === true,
    includeUsage: (b.stream_options as { include_usage?: unknown } | null | undefined)?.include_usage === true,
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Over the limit, the rest is read and dropped, and only then refused: an answer sent while the app is
  // still writing races with the closed socket, and the app sees a network error instead of the 413.
  for await (const c of req as AsyncIterable<Buffer>) {
    if ((size += c.length) <= MAX_BODY_BYTES) chunks.push(c);
    else if (size > 32 * MAX_BODY_BYTES) break;
  }
  if (size > MAX_BODY_BYTES) throw new HttpError(413, "the request is too large");
  return Buffer.concat(chunks).toString("utf8");
}

const digest = (s: string) => createHash("sha256").update(s).digest();
const usdc = (amount: bigint) => Number(amount) / 1e7;

export function createGateway(o: GatewayOptions): Server {
  const total = { answers: 0, tokens: 0, vouchers: 0, paid: 0n, settled: 0n };
  /** One payment at a time: true while an answer is being paid. */
  let paying = false;
  /** The apps waiting for their turn, in order of arrival. */
  const line: (() => void)[] = [];
  /** Waits for this app's turn. An app that hangs up leaves the line at once, so its place is free for another. */
  const myTurn = (signal: AbortSignal): Promise<void> => {
    if (!paying) {
      paying = true;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const leave = () => {
        line.splice(line.indexOf(start), 1);
        reject(new Error("the app hung up while waiting"));
      };
      const start = () => {
        signal.removeEventListener("abort", leave);
        resolve();
      };
      signal.addEventListener("abort", leave, { once: true });
      line.push(start);
    });
  };
  const endTurn = () => {
    const next = line.shift();
    if (next) next();
    else paying = false;
  };

  async function chat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Also makes browsers ask for permission first, which they do not get.
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "send the body as application/json");
    const q = parseChatRequest(await readBody(req));
    if (line.length + Number(paying) >= MAX_WAITING) throw new HttpError(429, "too many requests are waiting for the payment channel");

    const gone = new AbortController();
    res.on("close", () => gone.abort());
    const base = { id: `chatcmpl-${randomUUID()}`, created: Math.floor(Date.now() / 1000) };
    const event = (data: unknown) => void res.write(`data: ${JSON.stringify(data)}\n\n`);
    const chunk = (delta: object, finish: string | null, model = "leash") =>
      event({ ...base, object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish }] });
    const onText = (text: string) => {
      if (!q.stream || gone.signal.aborted) return;
      // Headers wait for the first paid token, so a refused payment is still a normal HTTP error.
      if (!res.headersSent) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        chunk({ role: "assistant", content: "" }, null);
      }
      chunk({ content: text }, null);
    };

    const count = (r: AskResult) => {
      total.answers++;
      total.tokens += r.tokens;
      total.vouchers += r.vouchers;
      total.paid += r.paid;
      total.settled += r.settled ?? 0n;
      o.onPaid?.(r);
    };
    await myTurn(gone.signal);
    let r: AskResult;
    try {
      r = await o.pay(q.messages, q.maxTokens, onText, gone.signal);
    } catch (e) {
      // The app hung up or the answer failed: what already arrived was paid for, so it still counts.
      if ((e instanceof CancelledError || e instanceof PartlyPaidError) && (e.partial.paid > 0n || e.partial.tokens > 0 || e.partial.settled)) count(e.partial);
      throw e;
    } finally {
      endTurn();
    }
    count(r);

    // The tokens paid for. The prompt counts only when the provider charges for it.
    const input = r.inputTokens ?? 0;
    const usage = { prompt_tokens: input, completion_tokens: r.tokens, total_tokens: input + r.tokens };
    // `settled_usdc`: tokens an earlier answer left unpaid, which this answer's vouchers paid too.
    const leash = { paid_usdc: usdc(r.paid), settled_usdc: usdc(r.settled ?? 0n), vouchers: r.vouchers };
    if (!q.stream) {
      const message = { role: "assistant", content: r.text, refusal: null };
      return json(res, 200, { ...base, object: "chat.completion", model: r.model, choices: [{ index: 0, message, finish_reason: r.finish, logprobs: null }], usage, leash });
    }
    if (!res.headersSent) onText("");
    chunk({}, r.finish, r.model);
    if (q.includeUsage) event({ ...base, object: "chat.completion.chunk", model: r.model, choices: [], usage, leash });
    res.end("data: [DONE]\n\n");
  }

  const server = createServer((req, res) => {
    void (async () => {
      const port = (server.address() as AddressInfo).port;
      if (!sameSite(req.headers, port)) throw new HttpError(403, "this gateway answers only apps on this machine");
      if (o.apiKey !== undefined) {
        const sent = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
        if (!timingSafeEqual(digest(sent), digest(o.apiKey))) throw new HttpError(401, "wrong or missing API key");
      }
      const path = URL.parse(req.url ?? "/", "http://x")?.pathname ?? req.url;
      if (req.method === "POST" && path === "/v1/chat/completions") return chat(req, res);
      if (req.method === "GET" && path === "/v1/models") return json(res, 200, { object: "list", data: [{ id: "leash", object: "model", created: 0, owned_by: "leash-orbit-mou" }] });
      if (req.method === "GET" && path === "/leash") return json(res, 200, { answers: total.answers, tokens: total.tokens, vouchers: total.vouchers, paid_usdc: usdc(total.paid), settled_usdc: usdc(total.settled) });
      throw new HttpError(404, `no such endpoint: ${req.method} ${path}`);
    })().catch((e: unknown) => {
      if (res.destroyed) return;
      const { status, message } = e instanceof HttpError ? e : (o.describe?.(e) ?? { status: 502, message: (e as Error).message });
      const paid = e instanceof PartlyPaidError ? ` (${usdc(e.partial.paid)} USDC was already paid for the part that arrived${e.partial.settled ? `, and ${usdc(e.partial.settled)} USDC for earlier unpaid tokens` : ""})` : "";
      const error = { message: message + paid, type: status === 402 ? "insufficient_quota" : status < 500 ? "invalid_request_error" : "api_error", param: null, code: null };
      // A failed answer may be partly paid. Do not let the app's SDK repeat it by itself.
      if (!res.headersSent) return json(res.setHeader("x-should-retry", "false"), status, { error });
      // Already streaming: say so in the stream, and leave out [DONE], so it never looks finished.
      res.end(`data: ${JSON.stringify({ error })}\n\n`);
    });
  });
  return server;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
}
