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
