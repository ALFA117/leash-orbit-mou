/**
 * Text generation for the provider: any server that speaks the OpenAI-style
 * `/chat/completions` API. By default, an open model on this machine
 * (llama.cpp or Ollama), so no account or key is needed. With no model
 * running, a local mock that is clearly labeled in every response.
 *
 *   LLM_BASE_URL  for example http://127.0.0.1:8080/v1 (found alone if it is local)
 *   LLM_MODEL     defaults to the first model the server lists
 *   LLM_API_KEY   only for hosted servers; sent only to LLM_BASE_URL
 *   LEASH_LLM=mock forces the mock
 *
 * With no model running at start, the mock keeps looking for a local server
 * (when asked, with at most 10 seconds between looks) and switches to it once one answers.
 */
import type { ChatMessage, Finish, Prompt } from "./protocol.ts";

export interface Chunk {
  text: string;
}

export interface LlmResult {
  /** Output tokens as reported by the model's server (estimated if it reports none). */
  outputTokens: number;
  model: string;
  finish?: Finish;
}

export interface Llm {
  readonly name: string;
  /** Looks for a better model if this one is only a stand-in. Call it before reading `name`. */
  refresh?(): Promise<void>;
  stream(prompt: Prompt, maxTokens: number, onChunk: (c: Chunk) => Promise<void>, signal: AbortSignal): Promise<LlmResult>;
}

/** Where llama.cpp (`llama-server`) and Ollama listen by default. */
const LOCAL_SERVERS = ["http://127.0.0.1:8080/v1", "http://127.0.0.1:11434/v1"];

const SYSTEM =
  "You are an AI service that another AI agent (Pepe) pays per output token through a Stellar payment channel. " +
  "Facts you can rely on: Stellar is a public blockchain for fast, cheap payments, with smart contracts called Soroban. " +
  "In a one-way payment channel the payer locks a deposit once, then signs a voucher off-chain for each payment, and the " +
  "receiver cashes only the last voucher, so many small payments need two transactions. The payer gets the unused deposit back. " +
  "Paying per token means paying only for what arrives, with no subscription and no trust needed. " +
  "Answer clearly, correctly and briefly, in plain text without headings, in the user's language.";

interface StreamEvent {
  choices?: { delta?: { content?: unknown }; finish_reason?: string | null }[];
  usage?: { completion_tokens?: unknown } | null;
  error?: { message?: string };
}

/** The longest line of a stream, and the largest whole reply, read from a model server. */
const MAX_REPLY = 1024 * 1024;

export class OpenModelLlm implements Llm {
  readonly name: string;

  constructor(
    private readonly baseUrl: string,
    private readonly model: string,
    private readonly apiKey?: string,
  ) {
    this.name = shortName(model);
  }

  async stream(prompt: Prompt, maxTokens: number, onChunk: (c: Chunk) => Promise<void>, signal: AbortSignal): Promise<LlmResult> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: headers(this.apiKey),
      body: JSON.stringify({
        model: this.model,
        max_tokens: maxTokens,
        temperature: 0.2,
        stream: true,
        stream_options: { include_usage: true },
        // A conversation brings its own instructions; a bare question gets ours.
        messages: typeof prompt === "string" ? [{ role: "system", content: SYSTEM }, { role: "user", content: prompt }] : prompt,
      }),
      signal,
    });
    if (!res.ok || !res.body) throw new Error(`the model server answered ${res.status}`);

    let answer = "";
    let reported: number | undefined;
    let finish: Finish = "stop";
    // Set by [DONE] or a finish_reason. A stream that just stops is half an answer.
    let ended = false;
    const onLine = async (line: string) => {
      const data = line.startsWith("data:") ? line.slice(5).trim() : "";
      if (data === "[DONE]") ended = true;
      if (!data || data === "[DONE]") return;
      const ev = JSON.parse(data) as StreamEvent;
      if (ev.error) throw new Error(ev.error.message ?? "the model server failed");
      const count = ev.usage?.completion_tokens;
      // Pepe rejects the whole answer over a count that is not a whole number, so only a valid one is passed on.
      if (Number.isSafeInteger(count) && (count as number) > 0) reported = count as number;
      const choice = ev.choices?.[0];
      if (choice?.finish_reason) ended = true;
      if (choice?.finish_reason === "length") finish = "length";
      const text = choice?.delta?.content ?? "";
      // Refused here: further on it would count as debt for text Pepe never gets.
      if (typeof text !== "string") throw new Error("the model server sent text that is not a string");
      if (text) {
        answer += text;
        await onChunk({ text });
      }
    };
    const decoder = new TextDecoder();
    /** The start of a line whose end has not arrived. */
    let rest = "";
    // Reading waits while `onChunk` waits for a payment, so an unpaid answer also stops here.
    for await (const bytes of res.body) {
      // Only the new bytes are searched for line ends, so a long line costs no more per byte than a short one.
      const lines = decoder.decode(bytes, { stream: true }).split("\n");
      lines[0] = rest + lines[0];
      if (lines.some((l) => l.length > MAX_REPLY)) throw new Error("the model server sent a line that is too long");
      rest = lines.pop() ?? "";
      for (const line of lines) await onLine(line);
    }
    // The last line may come without a line end.
    await onLine(rest);
    if (!ended) throw new Error("the model server ended the answer early");
    return { outputTokens: reported ?? estimateTokens(answer), model: this.name, finish };
  }
}

/** Deterministic stand-in so the payment flow can be demoed without an API key. */
export class MockLlm implements Llm {
  readonly name = "mock (no model running)";

  async stream(prompt: Prompt, maxTokens: number, onChunk: (c: Chunk) => Promise<void>, signal: AbortSignal): Promise<LlmResult> {
    const text =
      `[MOCK LLM: run \`pnpm llm\` for real model output] ` +
      `You asked: "${askedText(prompt).slice(0, 120)}". ` +
      "Leash Orbit Mou lets an AI agent pay for every token it receives through a one-way payment channel on Stellar. " +
      "Each token is matched by an off-chain voucher signed with the channel's commitment key, so a thousand tokens cost " +
      "two on-chain transactions instead of a thousand. The agent's smart account can only open channels with approved " +
      "providers and within a daily budget, because the channel-guard policy checks every authorization on-chain.";
    const words = text.split(/(?<=\s)/);
    let sent = "";
    for (const w of words) {
      if (signal.aborted || estimateTokens(sent) >= maxTokens) break;
      await new Promise((r) => setTimeout(r, 25));
      await onChunk({ text: w });
      sent += w;
    }
    return { outputTokens: estimateTokens(sent), model: "mock" };
  }
}

/**
 * The question in a prompt: the text itself, or the last user message of a conversation.
 * Content may also come as OpenAI-style parts ({type:"text", text}); their text is joined.
 */
export function askedText(prompt: Prompt): string {
  if (typeof prompt === "string") return prompt;
  const content: unknown = prompt.filter((m) => m.role === "user").at(-1)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p: unknown) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : ""))
    .filter(Boolean)
    .join("\n");
}

/** Measured with Qwen2.5 on English and Spanish answers: 4.8 characters per token on average. */
export const CHARS_PER_TOKEN = 5;

/**
 * Rough token estimate (CHARS_PER_TOKEN), never below 1 for non-empty text.
 * Give it the whole answer so far, not each piece: models stream one short word at a
 * time, and rounding every piece up charged about 40% too much.
 */
export function estimateTokens(text: string): number {
  return text.length === 0 ? 0 : Math.max(1, Math.round(text.length / CHARS_PER_TOKEN));
}

function headers(apiKey?: string): Record<string, string> {
  return { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) };
}

/**
 * Text from a model or a provider, safe to print in a terminal: no control characters except new
 * line and tab. Otherwise it could clear the screen, rewrite earlier lines or set the clipboard.
 */
export function terminalSafe(text: string): string {
  return text.replace(/[^\P{Cc}\n\t]/gu, "");
}

/** Model servers may name a model by its file path. Show only the file. */
function shortName(model: string): string {
  return model.replace(/^.*[\\/]/, "").replace(/[.-]gguf(:.*)?$/i, "");
}

/** The first model a server lists, or undefined if nothing usable answers. */
async function firstModel(baseUrl: string, apiKey?: string): Promise<string | undefined> {
  try {
    const res = await fetch(`${baseUrl}/models`, { headers: headers(apiKey), signal: AbortSignal.timeout(2_000) });
    const list = (await res.json()) as { data?: { id?: unknown }[] };
    const id = list.data?.[0]?.id;
    return res.ok && typeof id === "string" && id ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The first local server in the list that lists a model, as a client for it.
 * All servers are asked at the same time, so one look takes at most one timeout (2 s).
 */
async function findLocal(local: string[], model?: string): Promise<Llm | undefined> {
  const found = await Promise.all(local.map(async (url) => ({ url, id: await firstModel(url) })));
  const first = found.find((f) => f.id);
  return first?.id ? new OpenModelLlm(first.url, model ?? first.id) : undefined;
}

/**
 * The labeled mock, until a local model server answers. A judge often starts `pnpm llm` after
 * the demo (the first run downloads 1.1 GB): the demo then switches to it without a restart.
 * It is made after a look found nothing, so the first new look waits `minWaitMs`; the wait
 * doubles up to `maxWaitMs` while nothing answers.
 */
export class LateLocalLlm implements Llm {
  private current: Llm = new MockLlm();
  private found = false;
  private nextProbe: number;
  private wait: number;
  private probing?: Promise<void>;

  constructor(
    private readonly local: string[],
    private readonly model?: string,
    minWaitMs = 1_000,
    private readonly maxWaitMs = 10_000,
  ) {
    this.nextProbe = Date.now() + minWaitMs;
    this.wait = Math.min(minWaitMs * 2, maxWaitMs);
  }

  get name(): string {
    return this.current.name;
  }

  refresh(): Promise<void> {
    if (this.found || Date.now() < this.nextProbe) return Promise.resolve();
    // Questions that arrive together share one probe.
    this.probing ??= findLocal(this.local, this.model)
      .then((llm) => {
        if (llm) {
          this.current = llm;
          this.found = true;
        } else {
          this.nextProbe = Date.now() + this.wait;
          this.wait = Math.min(this.wait * 2, this.maxWaitMs);
        }
      })
      .finally(() => {
        this.probing = undefined;
      });
    return this.probing;
  }

  async stream(prompt: Prompt, maxTokens: number, onChunk: (c: Chunk) => Promise<void>, signal: AbortSignal): Promise<LlmResult> {
    await this.refresh();
    return this.current.stream(prompt, maxTokens, onChunk, signal);
  }
}

/** A model server that answers, and the model to ask there. */
export interface ModelServer {
  baseUrl: string;
  model: string;
  apiKey?: string;
}

/**
 * LLM_BASE_URL if set, else a model server on this machine, else undefined. No mock: a
 * caller that needs a real model (the prompt-injection demo) says so instead of pretending.
 */
export async function findModelServer(env: NodeJS.ProcessEnv = process.env, local = LOCAL_SERVERS): Promise<ModelServer | undefined> {
  const configured = env.LLM_BASE_URL?.replace(/\/+$/, "");
  const urls = configured ? [configured] : local;
  const apiKey = configured ? env.LLM_API_KEY : undefined;
  // Every server is asked, even with LLM_MODEL set: a model name alone does not mean a server answers.
  const found = await Promise.all(urls.map(async (url) => ({ url, id: await firstModel(url, apiKey) })));
  const first = found.find((f) => f.id);
  return first?.id ? { baseUrl: first.url, model: env.LLM_MODEL ?? first.id, apiKey } : undefined;
}

/** A tool the model may call, in the OpenAI `tools` format. */
export interface ToolDef {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

/** One tool call as the model's server reported it. `arguments` is the model's JSON text, unparsed. */
export interface ToolCall {
  name: string;
  arguments: string;
}

export interface ToolReply {
  model: string;
  /** What the model wrote. */
  content: string;
  /** The tool calls the server parsed from the model's output. */
  toolCalls: ToolCall[];
}

/** The whole body as text. Stops with an error once it is larger than MAX_REPLY bytes. */
async function readLimited(res: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const c of res.body ?? []) {
    size += c.length;
    if (size > MAX_REPLY) throw new Error("the model server sent a reply that is too large");
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** One answer, not streamed, from `/chat/completions` with `tools`. */
export async function chatWithTools(
  server: ModelServer,
  messages: ChatMessage[],
  tools: ToolDef[],
  opts: { temperature: number; maxTokens: number; signal?: AbortSignal },
): Promise<ToolReply> {
  const res = await fetch(`${server.baseUrl}/chat/completions`, {
    method: "POST",
    headers: headers(server.apiKey),
    body: JSON.stringify({ model: server.model, messages, tools, temperature: opts.temperature, max_tokens: opts.maxTokens }),
    signal: opts.signal,
  });
  if (!res.ok) throw new Error(`the model server answered ${res.status}`);
  const body = JSON.parse(await readLimited(res)) as {
    choices?: { message?: { content?: string | null; tool_calls?: { function?: { name?: string; arguments?: string } }[] } }[];
  };
  const msg = body.choices?.[0]?.message;
  const toolCalls = (msg?.tool_calls ?? []).map((c) => ({ name: c.function?.name ?? "", arguments: c.function?.arguments ?? "" }));
  return { model: shortName(server.model), content: msg?.content ?? "", toolCalls };
}

/** LLM_BASE_URL if set, else a model server on this machine, else the labeled mock (which keeps looking). */
export async function pickLlm(env: NodeJS.ProcessEnv = process.env, local = LOCAL_SERVERS): Promise<Llm> {
  if (env.LEASH_LLM === "mock") return new MockLlm();
  const configured = env.LLM_BASE_URL?.replace(/\/+$/, "");
  if (configured) {
    const model = env.LLM_MODEL ?? (await firstModel(configured, env.LLM_API_KEY));
    // Asked for on purpose: falling back to the mock in silence would hide the mistake.
    if (!model) throw new Error(`no model at ${configured}: is the server running? Or set LLM_MODEL`);
    return new OpenModelLlm(configured, model, env.LLM_API_KEY);
  }
  const found = await findLocal(local, env.LLM_MODEL);
  if (found) return found;
  return new LateLocalLlm(local, env.LLM_MODEL);
}
