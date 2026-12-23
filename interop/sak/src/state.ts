/**
 * The run file in data/ (gitignored): the run's fresh testnet secrets plus the
 * addresses created so far, rewritten after each step so `pnpm run recover`
 * can finish a run that stopped half way.
 */
import { readFileSync, writeFileSync } from "node:fs";

export interface RunState {
  note: string;
  targetFile?: string;
  paramsVersion?: 5 | 6;
  feePayer: string;
  provider: string;
  owner: string;
  agent: string;
  voucher: string;
  /** v6 with freshMerchant: the merchant the demo paid directly. */
  merchant?: string;
  wallet?: string;
  agentRule?: number;
  channel?: string;
  /** Set once the channel's money is back in the wallet. */
  channelRecovered?: boolean;
}

export function writeRunState(file: string, state: RunState): void {
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

export function readRunState(file: string): RunState {
  const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<RunState>;
  for (const k of ["feePayer", "provider", "owner", "agent", "voucher"] as const) {
    if (typeof raw[k] !== "string") throw new Error(`${file}: missing "${k}"`);
  }
  return raw as RunState;
}
