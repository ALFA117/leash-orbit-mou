import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Local state (Pepe's channel keys, the provider's best vouchers). Gitignored. */
export function dataDir(): string {
  return process.env.LEASH_DATA_DIR || join(ROOT, "data");
}

/** Public IDs written by scripts/deploy-testnet.sh. */
export interface Deployment {
  network: string;
  rpcUrl: string;
  networkPassphrase: string;
  usdc: string;
  channelWasmHash: string;
  factory: string;
  ed25519Verifier: string;
  channelGuard: string;
  pepeAccount: string;
  agentRuleId: number;
  ownerRuleId: number;
  provider: string;
  /** Second provider the owner approved later (pnpm approve-provider). */
  provider2?: string;
  ownerPublicKey: string;
  agentPublicKey: string;
  /** The voucher key channel-guard pins (ed25519 public key, hex). Since v5. */
  commitmentPublicKey: string;
  dailyLimit: string;
  maxRefundWait: number;
  /** Merchants Pepe may pay directly (v6). Empty or missing: direct payments are off. */
  merchants?: string[];
  /** Largest single direct payment, in USDC base units (v6). "0" or missing: direct payments are off. */
  maxPayment?: string;
}

export function loadDeployment(network = process.env.LEASH_NETWORK ?? "testnet"): Deployment {
  const file = join(ROOT, "deployments", `${network}.json`);
  return JSON.parse(readFileSync(file, "utf8")) as Deployment;
}

/** "vouchers" holds the key that signs Pepe's vouchers, kept in its own file, apart from the agent's signing key. */
export type Role = "agent" | "owner" | "provider" | "vouchers";

/** One file per role, so a machine that runs Pepe needs neither the owner's key nor the provider's. */
export function secretsFile(role: Role, network = process.env.LEASH_NETWORK ?? "testnet"): string {
  return join(ROOT, role === "agent" ? `.env.${network}` : `.env.${network}.${role}`);
}

/** Local secrets of the given roles only (written by the deploy script, gitignored). */
export function loadSecrets(...roles: Role[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const role of roles) {
    const file = secretsFile(role);
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m?.[1] && m[2] !== undefined) out[m[1]] = m[2].trim();
    }
  }
  for (const [k, v] of Object.entries(process.env)) if (v && /^[A-Z0-9_]+$/.test(k) && !(k in out)) out[k] = v;
  return out;
}

export function need(secrets: Record<string, string>, key: string): string {
  const v = secrets[key];
  if (!v) throw new Error(`Missing ${key}: run scripts/deploy-testnet.sh or set it in the environment`);
  return v;
}
