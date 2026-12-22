/** Fixed facts of the testnet run and the knobs read from the environment. */
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_ROOT = join(PKG_DIR, "..", "..");
/** Fresh keys of this package (merchant, G client, local facilitator). Gitignored. */
export const DATA_DIR = process.env.X402_DATA_DIR || join(PKG_DIR, "data");
export const KEYS_FILE = join(DATA_DIR, "keys.json");
/** The committed record of the testnet runs (public data only). Scripts update it only with X402_RECORD=1. */
export const COMMITTED_RESULT_FILE = join(PKG_DIR, "result-testnet.json");

/**
 * Where a run writes its record. X402_RESULT_FILE wins; X402_RECORD=1 updates the
 * committed result-testnet.json; otherwise data/result-testnet.json (gitignored), so a
 * run in a fresh clone never rewrites the committed evidence.
 */
export function resultFile(env: NodeJS.ProcessEnv = process.env, dataDir = DATA_DIR): string {
  if (env.X402_RESULT_FILE) return env.X402_RESULT_FILE;
  if (env.X402_RECORD === "1") return COMMITTED_RESULT_FILE;
  return join(dataDir, "result-testnet.json");
}
export const RESULT_FILE = resultFile();

export const NETWORK = "stellar:testnet" as const;
export const PASSPHRASE = "Test SDF Network ; September 2015";
export const RPC_URL = process.env.X402_RPC_URL || "https://soroban-testnet.stellar.org";
export const HORIZON_URL = process.env.X402_HORIZON_URL || "https://horizon-testnet.stellar.org";
export const FRIENDBOT_URL = "https://friendbot.stellar.org";

/** Circle's testnet USDC: classic asset and its Stellar Asset Contract. */
export const USDC_CODE = "USDC";
export const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
export const USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

/** 0.01 USDC in base units (7 decimals). */
export const PRICE_UNITS = 100_000n;
export const PAID_ROUTE = "/x402/summary";

export const PUBLIC_FACILITATOR = "https://www.x402.org/facilitator";
/** Default ceiling of @x402/stellar 2.34.0's exact facilitator (resource fee + inclusion fee). */
export const DEFAULT_MAX_FEE_STROOPS = 50_000;

/** Fee ceiling of the local facilitator: X402_MAX_FEE_STROOPS (a positive integer), default 50000. */
export function maxFeeStroops(value = process.env.X402_MAX_FEE_STROOPS): number {
  if (value === undefined || value === "") return DEFAULT_MAX_FEE_STROOPS;
  if (!/^[1-9][0-9]*$/.test(value)) throw new Error(`X402_MAX_FEE_STROOPS must be a positive integer, not ${value}`);
  return Number(value);
}
export const MAX_FEE_STROOPS = maxFeeStroops();

export const SELLER_PORT = Number(process.env.X402_SELLER_PORT || 9142);
export const FACILITATOR_PORT = Number(process.env.X402_FACILITATOR_PORT || 9143);

/** Ports 9100-9199 only: other ports on this machine belong to running services. */
export function checkPort(port: number): number {
  if (!Number.isInteger(port) || port < 9100 || port > 9199) throw new Error(`port ${port} is outside 9100-9199`);
  return port;
}

export type FacilitatorChoice = { kind: "public"; url: string } | { kind: "local"; port: number };

/** X402_FACILITATOR: unset or "public" = the public test facilitator; "local" = ours; any other value = that URL. */
export function facilitatorChoice(value = process.env.X402_FACILITATOR): FacilitatorChoice {
  if (!value || value === "public") return { kind: "public", url: PUBLIC_FACILITATOR };
  if (value === "local") return { kind: "local", port: checkPort(FACILITATOR_PORT) };
  if (!/^https?:\/\//.test(value)) throw new Error(`X402_FACILITATOR must be "public", "local" or a URL, not ${value}`);
  return { kind: "public", url: value.replace(/\/$/, "") };
}

export function facilitatorUrl(choice: FacilitatorChoice): string {
  return choice.kind === "local" ? `http://127.0.0.1:${choice.port}` : choice.url;
}

export function facilitatorLabel(choice: FacilitatorChoice): string {
  return choice.kind === "local" ? `local facilitator (${facilitatorUrl(choice)})` : `public facilitator (${choice.url})`;
}

export function expertTx(hash: string): string {
  return `https://stellar.expert/explorer/testnet/tx/${hash}`;
}

/** Never print a secret in full. */
export function redact(secret: string): string {
  return `${secret.slice(0, 4)}…${secret.slice(-2)}`;
}

/** True when this module is the script being run (not imported). */
export function isMain(moduleUrl: string): boolean {
  const entry = process.argv[1];
  return entry !== undefined && moduleUrl === pathToFileURL(entry).href;
}
