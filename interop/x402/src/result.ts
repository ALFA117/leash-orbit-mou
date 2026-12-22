/**
 * Run records: public data only (addresses, hashes, fees, errors). Never a secret.
 * Written to RESULT_FILE (see config.ts): data/result-testnet.json by default, the
 * committed result-testnet.json only with X402_RECORD=1.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { RESULT_FILE } from "./config.ts";

const SECRET = /\bS[A-Z2-7]{55}\b/;

export const RESULT_NOTE =
  "Stellar testnet only. Test money. Settlement hashes were looked up on Horizon testnet by the script that recorded them; setup hashes (friendbot, trustlines, DEX swap) are the hashes Horizon or friendbot returned on submit.";

export function recordResult(section: string, data: unknown, file = RESULT_FILE): void {
  const all = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
  all.note = RESULT_NOTE;
  all[section] = data;
  const text = `${JSON.stringify(all, null, 2)}\n`;
  if (SECRET.test(text)) throw new Error(`refusing to write a Stellar secret key into ${file}`);
  mkdirSync(dirname(file), { recursive: true });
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
