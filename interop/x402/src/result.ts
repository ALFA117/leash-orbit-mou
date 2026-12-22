/** result-testnet.json: public data only (addresses, hashes, fees, errors). Never a secret. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { RESULT_FILE } from "./config.ts";

const SECRET = /\bS[A-Z2-7]{55}\b/;

export function recordResult(section: string, data: unknown, file = RESULT_FILE): void {
  const all = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
  all.note ??= "Stellar testnet only. Test money. Every hash was confirmed on Horizon testnet by the script that wrote it.";
  all[section] = data;
  const text = `${JSON.stringify(all, null, 2)}\n`;
  if (SECRET.test(text)) throw new Error("refusing to write a Stellar secret key into result-testnet.json");
  writeFileSync(file, text);
}

export interface EarlierRun {
  date: string;
  facilitator: string;
  transaction: string;
  explorer?: string;
  fee_charged_stroops?: number;
  setupTransactions?: unknown[];
}

/**
 * Settled runs already recorded in `section` (the current one first, then its own
 * earlier runs), so a new run never erases evidence of an older one.
 */
export function earlierRuns(section: string, file = RESULT_FILE): EarlierRun[] {
  if (!existsSync(file)) return [];
  const all = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const cur = all[section] as
    | { settled?: boolean; date?: string; facilitator?: string; transaction?: string; explorer?: string; horizon?: { fee_charged_stroops?: number }; setupTransactions?: unknown[]; earlierRuns?: EarlierRun[] }
    | undefined;
  if (!cur) return [];
  const older = cur.earlierRuns ?? [];
  if (!cur.settled || !cur.transaction || !cur.date || !cur.facilitator) return older;
  const run: EarlierRun = { date: cur.date, facilitator: cur.facilitator, transaction: cur.transaction };
  if (cur.explorer) run.explorer = cur.explorer;
  if (cur.horizon?.fee_charged_stroops !== undefined) run.fee_charged_stroops = cur.horizon.fee_charged_stroops;
  if (cur.setupTransactions?.length) run.setupTransactions = cur.setupTransactions;
  return [run, ...older];
}
