/**
 * How many tokens one channel must carry before its fixed cost (open + close) is a small share
 * of what it carries. Arithmetic only: it reads nothing from the network and submits nothing.
 *
 *   pnpm costs:volume
 *   pnpm costs:volume --fee 375469 --xlm-usd 0.117294
 *
 * Defaults, so the output matches docs/COSTS.md:
 * - fee: 375,469 stroops, the recorded v6 headline run of 2026-12-24 (testnet, Horizon fee_charged):
 *   open c42a14e8… 353,023 + provider's close 7c27ec1b… 22,446. Both are in web/proof.json.
 * - XLM price: $0.117294, CoinGecko simple price API, last updated 2026-12-24 19:50:02 UTC.
 * - 1 USDC = $1. A price of N base units per token is N x $0.10 per million tokens.
 */
import { feeSharePercent, feeUsd, tokensForFeeShare, type FeeShareInput } from "./costs-lib.ts";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

/** "0.117294" -> 117294n (millionths of a dollar). */
function microUsd(text: string): bigint {
  const m = text.match(/^(\d*)\.?(\d{0,6})$/);
  if (!m || text === "" || text === ".") throw new Error(`--xlm-usd "${text}" is not a dollar amount with at most 6 decimals`);
  return BigInt(m[1] || "0") * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
}

const feeText = arg("--fee", "375469");
if (!/^\d+$/.test(feeText)) throw new Error(`--fee "${feeText}" is not a whole number of stroops`);
const feeStroops = BigInt(feeText);
const xlmText = arg("--xlm-usd", "0.117294");
const xlmMicroUsd = microUsd(xlmText);

const group = (n: bigint) => n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
/** Base units -> USDC with 7 decimals, trailing zeros cut. */
const usdc = (units: bigint) => {
  const s = units.toString().padStart(8, "0");
  return `${group(BigInt(s.slice(0, -7)))}.${s.slice(-7)}`.replace(/\.?0+$/, "");
};

const prices: { label: string; base: bigint }[] = [
  { label: "1,000 base units (demo default, $100 per million)", base: 1_000n },
  { label: "20 base units ($2 per million)", base: 20n },
  { label: "2 base units ($0.20 per million)", base: 2n },
];
const DEPOSIT = 5_000_000n; // 0.5 USDC, Pepe's DEPOSIT_USDC

const base = { feeStroops, xlmMicroUsd };
console.log(`Fixed cost per channel: ${group(feeStroops)} stroops = ${(Number(feeStroops) / 1e7).toFixed(7)} XLM = $${feeUsd(base)} at $${xlmText}/XLM`);
console.log("The fee is paid once per channel. Its share falls as one channel carries more tokens; at a fixed share, a lower price needs more tokens.");
console.log("");
console.log("| Price per token | Tokens per channel for fees < 5% | Value | Tokens per channel for fees < 1% | Value | Fits in one 0.5 USDC channel (< 1%)? |");
console.log("|---|---:|---:|---:|---:|---|");
for (const p of prices) {
  const i: FeeShareInput = { ...base, priceBaseUnits: p.base };
  const five = tokensForFeeShare(i, 5n);
  const one = tokensForFeeShare(i, 1n);
  const fits = one * p.base <= DEPOSIT ? "yes" : `no: ${usdc(one * p.base)} USDC of tokens, in one channel or with top-ups`;
  console.log(`| ${p.label} | ${group(five)} | ${usdc(five * p.base)} USDC | ${group(one)} | ${usdc(one * p.base)} USDC | ${fits} |`);
}
console.log("");
console.log("Checks against recorded and simple cases:");
const demo: FeeShareInput = { ...base, priceBaseUnits: 1_000n };
console.log(`- recorded v6 run, 308 tokens at 1,000 base units (0.0308 USDC): fees = ${feeSharePercent(demo, 308n)} of the value`);
for (const p of prices) {
  const tokens = DEPOSIT / p.base;
  console.log(`- a 0.5 USDC channel spent to the end at ${p.base} base units (${group(tokens)} tokens): fees = ${feeSharePercent({ ...base, priceBaseUnits: p.base }, tokens)}`);
}
