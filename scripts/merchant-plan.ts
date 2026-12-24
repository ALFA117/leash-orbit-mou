// Decides the direct-payment settings for deploy-testnet.sh before anything is sent to testnet.
// Reads MERCHANTS, MAX_PAYMENT and DAILY_LIMIT from the environment and prints one line:
//   "<new merchant: yes|no> <max_payment> <merchants, comma-separated, or ->"
// Notes go to stderr. A setting channel-guard would refuse, or one that makes the control payment fail,
// stops here with exit 1 and a message, so no fee is spent on a deploy that cannot work.
import { pathToFileURL } from "node:url";
import { StrKey } from "@stellar/stellar-sdk";

const DEFAULT_MAX_PAYMENT = 1_000_000n; // 0.1 USDC (7 decimals)
const MAX_MERCHANTS = 20; // channel-guard's MAX_MERCHANTS

export interface MerchantPlan {
  newMerchant: boolean;
  merchants: string[];
  maxPayment: bigint;
  notes: string[];
}

export function merchantPlan(env: Record<string, string | undefined>): MerchantPlan {
  const raw = (env.MERCHANTS ?? "").replace(/\s+/g, "");
  const maxSet = (env.MAX_PAYMENT ?? "").trim();
  const dailyText = (env.DAILY_LIMIT ?? "50000000").trim();
  const notes: string[] = [];
  if (!/^[0-9]+$/.test(dailyText) || BigInt(dailyText) <= 0n) throw new Error(`DAILY_LIMIT must be a whole number of base units above 0, not "${dailyText}"`);
  if (maxSet !== "" && !/^[0-9]+$/.test(maxSet)) throw new Error(`MAX_PAYMENT must be a whole number of base units (1000000 is 0.1 USDC), not "${maxSet}"`);
  const daily = BigInt(dailyText);

  let newMerchant = false;
  let merchants: string[] = [];
  if (raw.toLowerCase() === "none") {
    merchants = [];
  } else if (raw === "") {
    if (maxSet !== "" && BigInt(maxSet) === 0n) notes.push("MAX_PAYMENT=0 turns direct payments off: no merchant is approved (the same as MERCHANTS=none)");
    else newMerchant = true;
  } else {
    merchants = raw.split(",").filter(Boolean);
    for (const m of merchants) {
      if (!StrKey.isValidEd25519PublicKey(m) && !StrKey.isValidContract(m)) throw new Error(`MERCHANTS: "${m}" is not a valid Stellar address (G... or C...). Use MERCHANTS=none to turn direct payments off`);
    }
    if (new Set(merchants).size !== merchants.length) throw new Error("MERCHANTS lists an address twice");
    if (merchants.length > MAX_MERCHANTS) throw new Error(`MERCHANTS lists ${merchants.length} addresses; channel-guard allows at most ${MAX_MERCHANTS}`);
  }

  const withMerchants = newMerchant || merchants.length > 0;
  let max: bigint;
  if (maxSet !== "") max = BigInt(maxSet);
  else if (withMerchants) max = daily < DEFAULT_MAX_PAYMENT ? daily : DEFAULT_MAX_PAYMENT;
  else max = 0n;
  if (withMerchants && max === 0n) throw new Error("MAX_PAYMENT=0 refuses every direct payment, so the merchants could never be paid. Set MAX_PAYMENT above 0, or use MERCHANTS=none");
  if (max > daily) throw new Error(`MAX_PAYMENT ${max} is over DAILY_LIMIT ${daily}; channel-guard would refuse the account (#4111 InvalidParams)`);
  if (withMerchants && maxSet === "" && max < DEFAULT_MAX_PAYMENT) notes.push(`MAX_PAYMENT defaults to DAILY_LIMIT (${daily}), which is under 0.1 USDC`);
  return { newMerchant, merchants, maxPayment: max, notes };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const p = merchantPlan(process.env);
    for (const n of p.notes) console.error(`  ${n}`);
    console.log(`${p.newMerchant ? "yes" : "no"} ${p.maxPayment} ${p.merchants.join(",") || "-"}`);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
