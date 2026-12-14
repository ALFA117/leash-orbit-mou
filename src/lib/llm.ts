/**
 * Text generation for the provider. Uses Claude when credentials are present
 * (ANTHROPIC_API_KEY or an `ant auth login` profile); otherwise a local mock
 * that is clearly labeled as such in every response.
 */
import Anthropic from "@anthropic-ai/sdk";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Chunk {
  text: string;
}

export interface LlmResult {
  /** Output tokens as reported by the model (exact for Claude, estimated for the mock). */
  outputTokens: number;
  model: string;
}

export interface Llm {
  readonly name: string;
  stream(prompt: string, maxTokens: number, onChunk: (c: Chunk) => Promise<void>, signal: AbortSignal): Promise<LlmResult>;
}

export const MODEL = process.env.LEASH_MODEL ?? "claude-opus-5-5";

const SYSTEM =
  "You are an AI service that another AI agent (Pepe) pays per output token through a Stellar payment channel. " +
  "Answer clearly and concisely in the user's language.";

export class ClaudeLlm implements Llm {
  readonly name = `claude:${MODEL}`;
  private readonly client = new Anthropic();

  async stream(prompt: string, maxTokens: number, onChunk: (c: Chunk) => Promise<void>, signal: AbortSignal): Promise<LlmResult> {
    // Server-side refusal fallback is on: a declined request is re-run on a
    // fallback model inside the same call (beta server-side-fallback-2026-07-01).
    const stream = this.client.beta.messages.stream(
      {
        model: MODEL,
        max_tokens: maxTokens,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: "low" },
        system: SYSTEM,
        messages: [{ role: "user", content: prompt }],
      },
      { signal },
    );
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        await onChunk({ text: event.delta.text });
      }
    }
    const final = await stream.finalMessage();
    if (final.stop_reason === "refusal") await onChunk({ text: "\n[the model declined this request]" });
    return { outputTokens: final.usage.output_tokens, model: final.model };
  }
}

/** Deterministic stand-in so the payment flow can be demoed without an API key. */
export class MockLlm implements Llm {
  readonly name = "mock (no Claude credentials found)";

  async stream(prompt: string, maxTokens: number, onChunk: (c: Chunk) => Promise<void>, signal: AbortSignal): Promise<LlmResult> {
    const text =
      `[MOCK LLM: set ANTHROPIC_API_KEY or run \`ant auth login\` for real Claude output] ` +
      `You asked: "${prompt.slice(0, 120)}". ` +
      "Leash Orbit Mou lets an AI agent pay for every token it receives through a one-way payment channel on Stellar. " +
      "Each token is matched by an off-chain voucher signed with the channel's commitment key, so a thousand tokens cost " +
      "two on-chain transactions instead of a thousand. The agent's smart account can only open channels with approved " +
      "providers and within a daily budget, because the channel-guard policy checks every authorization on-chain.";
    const words = text.split(/(?<=\s)/);
    let sent = 0;
    for (const w of words) {
      if (signal.aborted || sent >= maxTokens) break;
      await new Promise((r) => setTimeout(r, 25));
      await onChunk({ text: w });
      sent += estimateTokens(w);
    }
    return { outputTokens: sent, model: "mock" };
  }
}

/** Rough token estimate (~4 characters per token), never below 1 for non-empty text. */
export function estimateTokens(text: string): number {
  return text.length === 0 ? 0 : Math.max(1, Math.round(text.length / 4));
}

/**
 * True when the Anthropic SDK will find credentials: an API key or token in the
 * environment, a named profile, or the profile `ant auth login` saves on disk
 * (`$ANTHROPIC_CONFIG_DIR/credentials/*.json`, default ~/.config/anthropic, %APPDATA%\\Anthropic on Windows).
 */
export function hasClaudeCredentials(env: NodeJS.ProcessEnv = process.env, home = homedir()): boolean {
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_PROFILE) return true;
  const dir =
    env.ANTHROPIC_CONFIG_DIR ??
    (process.platform === "win32" && env.APPDATA ? join(env.APPDATA, "Anthropic") : join(home, ".config", "anthropic"));
  try {
    return readdirSync(join(dir, "credentials")).some((f) => f.endsWith(".json"));
  } catch {
    return false;
  }
}

export function pickLlm(): Llm {
  const forced = process.env.LEASH_LLM;
  if (forced === "mock") return new MockLlm();
  return forced === "claude" || hasClaudeCredentials() ? new ClaudeLlm() : new MockLlm();
}
