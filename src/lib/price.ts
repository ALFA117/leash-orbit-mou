/**
 * The price per output token, in USDC base units (7 decimals: 1 base unit = 0.0000001 USDC).
 *
 * The provider asks PRICE_PER_TOKEN. Pepe refuses any provider whose "ready" asks more
 * than MAX_PRICE_PER_TOKEN, before it signs a single voucher. Both default to LIST_PRICE.
 *
 * A value is either a whole number of base units ("1000") or a USDC amount with a
 * decimal point ("0.0001"). Both of those are the same price. The smallest price is
 * 1 base unit per token, which is $0.10 per million tokens at 1 USDC = $1.
 */
import { LIST_PRICE } from "./protocol.ts";

const DECIMALS = 7;

/** "1000" -> 1000n (base units); "0.0001" -> 1000n (USDC). Refuses zero, signs, exponents and more than 7 decimals. */
export function parsePrice(text: string, name = "price"): bigint {
  const t = text.trim();
  const whole = t.match(/^\d+$/);
  const decimal = t.match(/^(\d*)\.(\d{1,7})$/);
  let units: bigint;
  if (whole) units = BigInt(t);
  else if (decimal) units = BigInt(decimal[1] || "0") * 10n ** BigInt(DECIMALS) + BigInt(decimal[2]!.padEnd(DECIMALS, "0"));
  else throw new Error(`${name} "${text}" is not a price: write USDC base units (1000) or USDC with at most ${DECIMALS} decimals (0.0001)`);
  if (units <= 0n) throw new Error(`${name} must be above zero (the smallest price is 1 base unit, 0.0000001 USDC)`);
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
