/**
 * Fresh testnet identities for this package and the classic steps they need:
 * friendbot, a USDC trustline, and a DEX swap of testnet XLM into testnet USDC.
 * Secrets live only in data/keys.json (gitignored).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Asset, Horizon, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { FRIENDBOT_URL, HORIZON_URL, KEYS_FILE, PASSPHRASE, USDC_CODE, USDC_ISSUER } from "./config.ts";

export type Role = "merchant" | "client" | "facilitator";
export interface StoredKey {
  publicKey: string;
  secret: string;
}
export type Keys = Record<Role, StoredKey>;

export const USDC = new Asset(USDC_CODE, USDC_ISSUER);
export const horizon = new Horizon.Server(HORIZON_URL);

export function readKeys(file = KEYS_FILE): Partial<Keys> {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Partial<Keys>) : {};
}

/** Keys of the given roles, created (Keypair.random) the first time they are asked for. */
export function loadOrCreateKeys(roles: Role[], file = KEYS_FILE): Pick<Keys, Role> {
  const keys = readKeys(file);
  let changed = false;
  for (const role of roles) {
    if (keys[role]) continue;
    const kp = Keypair.random();
    keys[role] = { publicKey: kp.publicKey(), secret: kp.secret() };
    changed = true;
  }
  if (changed) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(keys, null, 2), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }
  return keys as Keys;
}

export function keypair(k: StoredKey): Keypair {
  return Keypair.fromSecret(k.secret);
}

export async function accountExists(publicKey: string): Promise<boolean> {
  const res = await fetch(`${HORIZON_URL}/accounts/${publicKey}`);
  return res.status === 200;
}

/** Friendbot, only when the account does not exist yet. Returns the funding hash, if any. */
export async function fundWithFriendbot(publicKey: string): Promise<string | undefined> {
  if (await accountExists(publicKey)) return undefined;
  const res = await fetch(`${FRIENDBOT_URL}/?addr=${publicKey}`);
  const body = (await res.json()) as { hash?: string; detail?: string };
  if (!res.ok) throw new Error(`friendbot failed for ${publicKey}: ${body.detail ?? res.status}`);
  return body.hash;
}

export interface Balances {
  xlm: string;
  usdc?: string;
}

export async function balances(publicKey: string): Promise<Balances> {
  const acc = await horizon.loadAccount(publicKey);
  const out: Balances = { xlm: "0" };
  for (const b of acc.balances) {
    if (b.asset_type === "native") out.xlm = b.balance;
    else if ("asset_code" in b && b.asset_code === USDC_CODE && b.asset_issuer === USDC_ISSUER) out.usdc = b.balance;
  }
  return out;
}

async function submit(kp: Keypair, ops: ReturnType<typeof Operation.changeTrust>[]): Promise<string> {
  const acc = await horizon.loadAccount(kp.publicKey());
  const builder = new TransactionBuilder(acc, { fee: "1000", networkPassphrase: PASSPHRASE }).setTimeout(120);
  for (const op of ops) builder.addOperation(op);
  const tx = builder.build();
  tx.sign(kp);
  const res = await horizon.submitTransaction(tx);
  return res.hash;
}

/** A USDC trustline, only when missing. Returns the hash, if a transaction was sent. */
export async function ensureUsdcTrustline(kp: Keypair): Promise<string | undefined> {
  if ((await balances(kp.publicKey())).usdc !== undefined) return undefined;
  return submit(kp, [Operation.changeTrust({ asset: USDC })]);
}

/** Path payment strict send to itself: `xlm` testnet XLM in, at least `minUsdc` testnet USDC out. */
export async function swapXlmForUsdc(kp: Keypair, xlm: string, minUsdc: string): Promise<string> {
  return submit(kp, [
    Operation.pathPaymentStrictSend({
      sendAsset: Asset.native(),
      sendAmount: xlm,
      destination: kp.publicKey(),
      destAsset: USDC,
      destMin: minUsdc,
      path: [],
    }),
  ]);
}

export interface HorizonTx {
  hash: string;
  successful: boolean;
  fee_charged: string;
  max_fee: string;
  ledger: number;
  created_at: string;
  fee_account?: string;
  source_account: string;
}

/** The transaction as Horizon testnet reports it, waiting a little for ingestion. */
export async function horizonTx(hash: string, tries = 20): Promise<HorizonTx> {
  for (let i = 0; i < tries; i++) {
    const res = await fetch(`${HORIZON_URL}/transactions/${hash}`);
    if (res.status === 200) return (await res.json()) as HorizonTx;
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`transaction ${hash} not found on Horizon testnet`);
}

/**
 * The transaction that carries this signed auth entry, among the newest ones that touched `account`.
 * A facilitator can settle and still answer with an error (we saw a 504), so its answer alone does not
 * say whether money moved. The entry holds a random nonce and a signature: only our payment contains it.
 * Throws if Horizon never answered: then nobody knows, and "not found" would be false.
 */
export async function findBySignedEntry(account: string, signedEntryXdr: string, tries = 10, waitMs = 2000): Promise<HorizonTx | undefined> {
  const entry = Buffer.from(signedEntryXdr, "base64");
  let answered = false;
  for (let i = 0; i < tries; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, waitMs));
    let page: { _embedded: { records: (HorizonTx & { envelope_xdr: string })[] } };
    try {
      const res = await fetch(`${HORIZON_URL}/accounts/${account}/transactions?order=desc&limit=20&include_failed=true`);
      if (res.status !== 200) continue;
      page = (await res.json()) as typeof page;
    } catch {
      continue;
    }
    answered = true;
    const tx = page._embedded.records.find((t) => Buffer.from(t.envelope_xdr, "base64").includes(entry));
    if (tx) return tx;
  }
  if (!answered) throw new Error("Horizon did not answer");
  return undefined;
}
