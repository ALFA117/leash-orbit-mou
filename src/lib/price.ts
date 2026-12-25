/**
 * The price per output token, in USDC base units (7 decimals: 1 base unit = 0.0000001 USDC),
 * and the provider's input-token policy.
 *
 * The provider asks PRICE_PER_TOKEN. Pepe refuses any provider whose "ready" asks more
 * than MAX_PRICE_PER_TOKEN, before it pays for a single token. Both default to LIST_PRICE.
 * Only the programs read the environment (src/provider/server.ts, src/demo/server.ts and
 * the agent and gateway CLIs). The Provider and Pepe classes default to LIST_PRICE, so the
 * tests do not depend on the shell.
 *
 * A value is either a whole number of base units ("1000") or a USDC amount with a
 * decimal point ("0.0001"). Both of those are the same price. Watch the decimal point:
 * "2" is 2 base units, "2.0" would be 2 USDC. So any price above MAX_SANE_PRICE
 * (0.01 USDC per token) is refused as a likely mistake. The smallest price is
 * 1 base unit per token, which is $0.10 per million tokens at 1 USDC = $1.
 *
 * Input tokens. The provider refuses a prompt above MAX_INPUT_TOKENS before it runs the
 * model, and may ask INPUT_PRICE_PER_TOKEN for each input token, paid by a voucher before
 * the model runs. Pepe refuses any provider whose "ready" asks more per input token than
 * MAX_INPUT_PRICE_PER_TOKEN. Both input prices default to 0: input is free, as before.
 */
import { estimateTokens } from "./llm.ts";
import { LIST_PRICE, MAX_PROMPT_CHARS, type Prompt } from "./protocol.ts";

const DECIMALS = 7;

/** 0.01 USDC per token ($10,000 per million tokens), 100 times the list price. Anything above is refused. */
export const MAX_SANE_PRICE = 100_000n;

/** "1000" -> 1000n (base units); "0.0001" -> 1000n (USDC). Refuses zero, signs, exponents, more than 7 decimals and prices above MAX_SANE_PRICE. */
export function parsePrice(text: string, name = "price"): bigint {
  const t = text.trim();
  const whole = t.match(/^\d+$/);
  const decimal = t.match(/^(\d*)\.(\d{1,7})$/);
  let units: bigint;
  if (whole) units = BigInt(t);
  else if (decimal) units = BigInt(decimal[1] || "0") * 10n ** BigInt(DECIMALS) + BigInt(decimal[2]!.padEnd(DECIMALS, "0"));
  else throw new Error(`${name} "${text}" is not a price: write USDC base units (1000) or USDC with at most ${DECIMALS} decimals (0.0001)`);
  if (units <= 0n) throw new Error(`${name} must be above zero (the smallest price is 1 base unit, 0.0000001 USDC)`);
  if (units > MAX_SANE_PRICE) {
    throw new Error(
      `${name} "${text}" is ${formatPrice(units)} per token, above the ${formatPrice(MAX_SANE_PRICE)} limit. ` +
        `A number with a decimal point is USDC, a whole number is base units: "2" is 2 base units, "2.0" is 2 USDC`,
    );
  }
  return units;
}

/** The price in the environment variable `name`, or `fallback` when it is unset or empty. */
export function priceFromEnv(name: string, fallback: bigint = LIST_PRICE): bigint {
  const v = process.env[name];
  return v === undefined || v.trim() === "" ? fallback : parsePrice(v, name);
}

/** 1000n -> "0.0001 USDC". */
export function formatPrice(units: bigint): string {
  const unit = 10n ** BigInt(DECIMALS);
  const frac = (units % unit).toString().padStart(DECIMALS, "0").replace(/0+$/, "");
  return `${units / unit}${frac ? `.${frac}` : ""} USDC`;
}

/** "1000 base units (0.0001 USDC, $100 per million tokens at 1 USDC = $1)": for the start-up log. */
export function describePrice(units: bigint): string {
  const perMillion = (Number(units) * 1e6) / 1e7;
  return `${units} base units (${formatPrice(units)}, $${perMillion} per million tokens at 1 USDC = $1)`;
}

/** The largest prompt any open can carry (MAX_PROMPT_CHARS at 5 characters per token): 4,000 tokens. The default MAX_INPUT_TOKENS. */
export const DEFAULT_MAX_INPUT_TOKENS = estimateTokens("x".repeat(MAX_PROMPT_CHARS));

/**
 * The input tokens of a prompt, as both sides count them: the same 5-characters rule as the
 * output, over the text of every message. The provider and Pepe see the same prompt, so they agree.
 */
export function inputTokens(prompt: Prompt): number {
  const text = typeof prompt === "string" ? prompt : prompt.map((m) => (typeof m.content === "string" ? m.content : "")).join("");
  return estimateTokens(text);
}

/** Like priceFromEnv, but 0 is allowed and is the default: for INPUT_PRICE_PER_TOKEN and MAX_INPUT_PRICE_PER_TOKEN. */
export function inputPriceFromEnv(name: string): bigint {
  const v = process.env[name];
  if (v === undefined || v.trim() === "" || /^0*(\.0*)?$/.test(v.trim())) return 0n;
  return parsePrice(v, name);
}

/** MAX_TOKENS: the most tokens one `pnpm agent` answer may have, a whole number of at least 1. Unset or empty: 300. */
export function maxTokensFromEnv(name = "MAX_TOKENS"): number {
  const v = process.env[name]?.trim() || "300";
  const n = Number(v);
  if (!/^\d+$/.test(v) || n < 1 || !Number.isSafeInteger(n)) throw new Error(`${name} "${v}" must be a whole number of tokens, at least 1`);
  return n;
}

/** DEPOSIT_USDC: what each channel opening or top-up locks, in USDC ("0.5"), as base units. Unset or empty: 0.5 USDC. */
export function depositFromEnv(name = "DEPOSIT_USDC"): bigint {
  const v = process.env[name]?.trim() || "0.5";
  const m = v.match(/^(\d{1,12})(?:\.(\d{1,7}))?$/) ?? v.match(/^()\.(\d{1,7})$/);
  const units = m ? BigInt(m[1] || "0") * 10n ** BigInt(DECIMALS) + BigInt((m[2] ?? "").padEnd(DECIMALS, "0")) : 0n;
  if (units <= 0n) throw new Error(`${name} "${v}" must be an amount of USDC above zero, with at most ${DECIMALS} decimals (0.5)`);
  return units;
}

/** MAX_INPUT_TOKENS: a whole number of tokens from 1 to DEFAULT_MAX_INPUT_TOKENS. Unset or empty: the default. */
export function maxInputTokensFromEnv(name = "MAX_INPUT_TOKENS"): number {
  const v = process.env[name]?.trim();
  if (v === undefined || v === "") return DEFAULT_MAX_INPUT_TOKENS;
  if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > DEFAULT_MAX_INPUT_TOKENS) {
    throw new Error(`${name} "${v}" must be a whole number of tokens from 1 to ${DEFAULT_MAX_INPUT_TOKENS} (a prompt is at most ${MAX_PROMPT_CHARS} characters)`);
  }
  return Number(v);
}
