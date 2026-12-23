/**
 * Which channel-guard deployment the demo installs, read from a JSON file.
 *
 * The default is channel-guard v5 on testnet. To run against v6, pass a file
 * with `paramsVersion: 6` (it also needs `merchants` and `max_payment`), or a
 * deployments/*.json file plus `--params-version 6` (its `maxPayment` is read too).
 */
import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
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
  /**
   * v6 only: the demo creates a fresh merchant account (with a USDC trustline),
   * puts it first in `merchants`, and pays it once for real within `max_payment`.
   */
  freshMerchant: boolean;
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
  let freshMerchant = false;
  if (version === 6) {
    const m = o.merchants ?? [];
    if (!Array.isArray(m) || !m.every((x) => typeof x === "string" && (StrKey.isValidEd25519PublicKey(x) || StrKey.isValidContract(x)))) {
      throw new Error(`${file}: merchants must be a list of G... or C... addresses`);
    }
    merchants = m as string[];
    // Target files use max_payment (as in GuardParams); deployments/*.json use maxPayment.
    if (o.max_payment !== undefined && o.maxPayment !== undefined && String(o.max_payment) !== String(o.maxPayment)) {
      throw new Error(`${file}: max_payment and maxPayment disagree`);
    }
    const mp = o.max_payment ?? o.maxPayment ?? "0";
    if ((typeof mp !== "string" && typeof mp !== "number") || !/^\d+$/.test(String(mp))) {
      throw new Error(`${file}: max_payment must be a non-negative integer (token base units)`);
    }
    maxPayment = BigInt(mp);
    const fm = o.freshMerchant ?? false;
    if (typeof fm !== "boolean") throw new Error(`${file}: freshMerchant must be true or false`);
    freshMerchant = fm;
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
    freshMerchant,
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

export interface RunFlags {
  /** `--out <file>`: where a passing run writes its public result. */
  out?: string;
  /** `--leave-open`: stop after the channel is opened (to try `pnpm run recover`). */
  leaveOpen: boolean;
}

export function runFlags(argv: string[]): RunFlags {
  const flags: RunFlags = { leaveOpen: false };
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1];
    if (argv[i] === "--out" && next) {
      flags.out = next;
      i++;
    } else if (argv[i] === "--leave-open") {
      flags.leaveOpen = true;
    }
  }
  return flags;
}

/**
 * Where the run's public result goes. Only a passing, complete run on the
 * default v5 target replaces the committed result-testnet.json. A run on another
 * target gets its own file next to it (result-testnet.<target name>.json), and a
 * failed or incomplete run goes to data/ (gitignored), so it can never replace
 * committed evidence. `--out` overrides the passing case only.
 */
export function resultFile(target: GuardTarget, flags: RunFlags, passed: boolean, startedAt: string): string {
  if (!passed) return join(PACKAGE_DIR, "data", `result-incomplete-${startedAt.replace(/[:.]/g, "-")}.json`);
  if (flags.out) return resolve(flags.out);
  if (resolve(target.file) === DEFAULT_TARGET_FILE) return join(PACKAGE_DIR, "result-testnet.json");
  const name = basename(target.file).replace(/\.json$/i, "").replace(/[^A-Za-z0-9._-]/g, "_");
  return join(PACKAGE_DIR, `result-testnet.${name}.json`);
}
