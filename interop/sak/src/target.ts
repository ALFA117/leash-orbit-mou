/**
 * Which channel-guard deployment the demo installs, read from a JSON file.
 *
 * The default is channel-guard v5 on testnet. To run against v6, pass a file
 * with `paramsVersion: 6` (it also needs `merchants` and `max_payment`), or a
 * deployments/*.json file plus `--params-version 6`.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StrKey } from "@stellar/stellar-sdk";

export const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_TARGET_FILE = join(PACKAGE_DIR, "targets", "v5-testnet.json");

export const TESTNET_RPC = "https://soroban-testnet.stellar.org";
export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

export type ParamsVersion = 5 | 6;

export interface GuardTarget {
  /** Where it was read from (for the result file). */
  file: string;
  rpcUrl: string;
  networkPassphrase: string;
  paramsVersion: ParamsVersion;
  channelGuard: string;
  factory: string;
  usdc: string;
  /** v6 only: merchants the agent may pay directly. */
  merchants: string[];
  /** v6 only: largest single direct payment, token base units. */
  maxPayment: bigint;
}

function contractId(raw: Record<string, unknown>, key: string, file: string): string {
  const v = raw[key];
  if (typeof v !== "string" || !StrKey.isValidContract(v)) {
    throw new Error(`${file}: "${key}" must be a contract ID (C...), got ${JSON.stringify(v)}`);
  }
  return v;
}

/** Validates a parsed target object. Pure, so the tests can call it. */
export function parseTarget(raw: unknown, file: string, versionOverride?: number): GuardTarget {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${file}: expected a JSON object`);
  const o = raw as Record<string, unknown>;
  const version = versionOverride ?? o.paramsVersion;
  if (version !== 5 && version !== 6) {
    throw new Error(`${file}: paramsVersion must be 5 or 6 (or pass --params-version), got ${JSON.stringify(version)}`);
  }
  const rpcUrl = typeof o.rpcUrl === "string" ? o.rpcUrl : TESTNET_RPC;
  const networkPassphrase = typeof o.networkPassphrase === "string" ? o.networkPassphrase : TESTNET_PASSPHRASE;
  if (networkPassphrase !== TESTNET_PASSPHRASE) throw new Error(`${file}: this demo runs on testnet only`);

  let merchants: string[] = [];
  let maxPayment = 0n;
  if (version === 6) {
    const m = o.merchants ?? [];
    if (!Array.isArray(m) || !m.every((x) => typeof x === "string" && (StrKey.isValidEd25519PublicKey(x) || StrKey.isValidContract(x)))) {
      throw new Error(`${file}: merchants must be a list of G... or C... addresses`);
    }
    merchants = m as string[];
    const mp = o.max_payment ?? "0";
    if ((typeof mp !== "string" && typeof mp !== "number") || !/^\d+$/.test(String(mp))) {
      throw new Error(`${file}: max_payment must be a non-negative integer (token base units)`);
    }
    maxPayment = BigInt(mp);
  }

  return {
    file,
    rpcUrl,
    networkPassphrase,
    paramsVersion: version,
    channelGuard: contractId(o, "channelGuard", file),
    factory: contractId(o, "factory", file),
    usdc: contractId(o, "usdc", file),
    merchants,
    maxPayment,
  };
}

export function loadTarget(file = DEFAULT_TARGET_FILE, versionOverride?: number): GuardTarget {
  const path = resolve(file);
  return parseTarget(JSON.parse(readFileSync(path, "utf8")), path, versionOverride);
}

/** `--target <file>` and `--params-version <5|6>` from argv (or SAK_TARGET / SAK_PARAMS_VERSION). */
export function targetFromArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): GuardTarget {
  let file = env.SAK_TARGET || DEFAULT_TARGET_FILE;
  let version: number | undefined = env.SAK_PARAMS_VERSION ? Number(env.SAK_PARAMS_VERSION) : undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    if (a === "--target" && next) {
      file = next;
      i++;
    } else if (a === "--params-version" && next) {
      version = Number(next);
      i++;
    }
  }
  return loadTarget(file, version);
}
