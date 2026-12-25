/**
 * A leashed payer for x402: an OpenZeppelin smart account (C address) whose
 * agent rule carries channel-guard. The auth entry is signed by
 * smartAccountSigner from the repo's src/lib/soroban.ts (OZ AuthPayload:
 * context rule ids + Ed25519 External signer through the verifier).
 *
 * Two copies of @stellar/stellar-sdk are in play (the repo's and this
 * package's). Only base64 XDR crosses between them: instanceof checks fail
 * across copies.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { Account, Address, Contract, Keypair, Operation, TransactionBuilder, humanizeEvents, nativeToScVal, rpc, xdr, type authorizeEntry } from "@stellar/stellar-sdk";
import type { ClientStellarSigner } from "@x402/stellar";
import { smartAccountSigner } from "../../../src/lib/soroban.ts";
import { PASSPHRASE, REPO_ROOT, RPC_URL, USDC_SAC } from "./config.ts";
import { contractErrors, type ContractError } from "./guard-codes.ts";

/** What a leashed run needs. Point `X402_LEASH` (or the first argument) at another file to change accounts. */
export interface LeashConfig {
  label: string;
  /** Smart account (C...) that pays. */
  account: string;
  /** Context rule of the agent key (channel-guard is its policy). */
  ruleId: number;
  /** channel-guard contract the rule carries. */
  guard: string;
  /** Ed25519 verifier contract the account trusts. */
  verifier: string;
  /** File with the agent key: JSON with agentSecretHex (and agentPublicKey), or KEY=value lines with AGENT_SECRET_HEX. Relative to the config file. */
  agentKeyFile: string;
  /** Token contract; default testnet USDC. */
  usdc?: string;
  /**
   * Merchant to pay (G... with a USDC trustline). Required when `expect.outcome` is
   * "settled": the merchant must be the one the guard approved, and data/keys.json
   * (the default, gitignored) holds a different fresh merchant on every machine.
   */
  merchant?: string;
  /** Price of the seller's route in USDC base units (7 decimals), as a string. Default "100000" (0.01 USDC). */
  price?: string;
  /** What this deployment is expected to do with a 0.01 USDC payment to `merchant`. */
  expect?: { outcome: "settled" } | { outcome: "refused"; code: number; name: string };
}

export interface Leash extends Omit<LeashConfig, "agentKeyFile"> {
  file: string;
  usdc: string;
  agentSecretHex: string;
  agentPublicHex: string;
}

export function loadLeash(file: string): Leash {
  const path = resolve(file);
  const cfg = JSON.parse(readFileSync(path, "utf8")) as LeashConfig;
  for (const k of ["label", "account", "guard", "verifier", "agentKeyFile"] as const) {
    if (typeof cfg[k] !== "string" || !cfg[k]) throw new Error(`${path}: missing ${k}`);
  }
  if (!Number.isInteger(cfg.ruleId)) throw new Error(`${path}: ruleId must be an integer`);
  if (!cfg.account.startsWith("C")) throw new Error(`${path}: account must be a contract (C...) address`);
  if (cfg.merchant !== undefined && !/^G[A-Z2-7]{55}$/.test(cfg.merchant)) throw new Error(`${path}: merchant must be a G... account address`);
  if (cfg.expect?.outcome === "settled" && !cfg.merchant) {
    throw new Error(`${path}: expect.outcome "settled" needs an explicit merchant (the one the guard approved); the default merchant in data/keys.json differs on every machine`);
  }
  if (cfg.price !== undefined && !/^[1-9][0-9]*$/.test(cfg.price)) throw new Error(`${path}: price must be a positive integer string (USDC base units)`);
  const keyFile = resolve(dirname(path), cfg.agentKeyFile);
  const secretHex = readAgentKey(keyFile);
  const derived = Buffer.from(Keypair.fromRawEd25519Seed(Buffer.from(secretHex, "hex")).rawPublicKey()).toString("hex");
  const { agentKeyFile: _ignored, ...rest } = cfg;
  return { ...rest, file: path, usdc: cfg.usdc ?? USDC_SAC, agentSecretHex: secretHex, agentPublicHex: derived };
}

function readAgentKey(file: string): string {
  if (!existsSync(file)) throw new Error(`agent key file not found: ${file}`);
  const text = readFileSync(file, "utf8");
  let hex: string | undefined;
  if (file.endsWith(".json")) hex = (JSON.parse(text) as { agentSecretHex?: string }).agentSecretHex;
  else hex = text.match(/^AGENT_SECRET_HEX=([0-9a-fA-F]{64})\s*$/m)?.[1];
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error(`${file}: no 32-byte agent secret (agentSecretHex / AGENT_SECRET_HEX)`);
  return hex.toLowerCase();
}

/** The repo's own @stellar/stellar-sdk, the copy src/lib/soroban.ts uses. */
type RootEntry = Parameters<typeof smartAccountSigner>[0];
interface RootSdk {
  xdr: { SorobanAuthorizationEntry: { fromXdr(input: string, format: "base64"): RootEntry } };
  authorizeEntry(
    entry: RootEntry,
    signer: ReturnType<typeof smartAccountSigner>,
    validUntilLedgerSeq: number,
    networkPassphrase: string,
  ): Promise<RootEntry>;
}
let rootSdk: Promise<RootSdk> | undefined;
function loadRootSdk(): Promise<RootSdk> {
  // Same file (realpath, ESM entry) that src/lib/soroban.ts resolves, so it is the same module instance.
  const req = createRequire(join(REPO_ROOT, "src", "lib", "soroban.ts"));
  const main = realpathSync(req.resolve("@stellar/stellar-sdk")); // <pkg>/lib/cjs/index.js
  const pkgDir = main.slice(0, main.lastIndexOf(`${sep}lib${sep}`));
  rootSdk ??= import(pathToFileURL(join(pkgDir, "lib", "esm", "index.js")).href) as Promise<RootSdk>;
  return rootSdk;
}

type AuthorizeEntry = typeof authorizeEntry;

/**
 * Replaces the SDK's authorizeEntry for the smart account: the entry goes to the
 * repo's SDK copy as base64, is signed there by smartAccountSigner, and comes back as base64.
 */
export function leashedAuthorizeEntry(leash: Leash): AuthorizeEntry {
  const fn = async (entry: xdr.SorobanAuthorizationEntry, _signer: unknown, validUntil: number, passphrase?: string) => {
    const who = entryAddress(entry);
    if (who !== leash.account) throw new Error(`auth entry is for ${who ?? "the source account"}, not the leashed account ${leash.account}`);
    const sdk = await loadRootSdk();
    const rootEntry = sdk.xdr.SorobanAuthorizationEntry.fromXdr(entry.toXdr("base64"), "base64");
    const sign = smartAccountSigner(rootEntry, {
      account: leash.account,
      ruleId: leash.ruleId,
      signer: { secretHex: leash.agentSecretHex, publicHex: leash.agentPublicHex, verifier: leash.verifier },
    });
    const signed = await sdk.authorizeEntry(rootEntry, sign, validUntil, passphrase ?? PASSPHRASE);
    return xdr.SorobanAuthorizationEntry.fromXdr(signed.toXdr("base64"), "base64");
  };
  return fn as unknown as AuthorizeEntry;
}

/**
 * x402 ClientStellarSigner for the smart account. signAuthEntry is never used: authorizeEntry does the work.
 * `onSigned` gets each signed entry (base64), to find the payment on chain later.
 */
export function leashedSigner(leash: Leash, onSigned?: (entryXdr: string) => void): ClientStellarSigner {
  const authorize = leashedAuthorizeEntry(leash);
  return {
    address: leash.account,
    signAuthEntry: async () => {
      throw new Error("a smart account signs through authorizeEntry, not signAuthEntry");
    },
    authorizeEntry: async (...args) => {
      const signed = await authorize(...args);
      onSigned?.(signed.toXdr("base64"));
      return signed;
    },
  };
}

export function entryAddress(entry: xdr.SorobanAuthorizationEntry): string | undefined {
  const c = entry.credentials;
  if (c.type === "sorobanCredentialsAddress") return Address.fromScAddress(c.address.address).toString();
  if (c.type === "sorobanCredentialsAddressV2") return Address.fromScAddress(c.addressV2.address).toString();
  return undefined;
}

/** Any valid G address works as the source of a simulation; it never has to exist. */
const SIM_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

function transferTx(usdc: string, from: string, to: string, amount: bigint, auth?: xdr.SorobanAuthorizationEntry[]) {
  const args = [nativeToScVal(from, { type: "address" }), nativeToScVal(to, { type: "address" }), nativeToScVal(amount, { type: "i128" })];
  const op = auth
    ? Operation.invokeContractFunction({ contract: usdc, function: "transfer", args, auth })
    : new Contract(usdc).call("transfer", ...args);
  return new TransactionBuilder(new Account(SIM_SOURCE, "0"), { fee: "100", networkPassphrase: PASSPHRASE }).addOperation(op).setTimeout(300).build();
}

export interface SignedTransfer {
  /** Base64 transaction with the signed auth entry, as an x402 exact payload carries it. Never submitted by this package. */
  transaction: string;
  validUntilLedger: number;
}

/**
 * token.transfer(from, to, amount) with `from`'s auth entry signed by `authorize`
 * (the leashed signer for a smart account, or the SDK's authorizeEntry with a Keypair for a G account).
 */
export async function signedTransfer(
  p: { usdc: string; from: string; to: string; amount: bigint; authorize: (e: xdr.SorobanAuthorizationEntry, validUntil: number) => Promise<xdr.SorobanAuthorizationEntry> },
  server = new rpc.Server(RPC_URL),
): Promise<SignedTransfer> {
  const sim = await server.simulateTransaction(transferTx(p.usdc, p.from, p.to, p.amount));
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error(`recording simulation failed: ${"error" in sim ? sim.error : "restore needed"}`);
  const { sequence } = await server.getLatestLedger();
  const validUntil = sequence + 12;
  const signed = await Promise.all((sim.result?.auth ?? []).map((e) => (entryAddress(e) === p.from ? p.authorize(e, validUntil) : e)));
  return { transaction: transferTx(p.usdc, p.from, p.to, p.amount, signed).toXDR(), validUntilLedger: validUntil };
}

/** The leashed account's transfer, signed by the agent key in `leash`. */
export function leashedTransfer(leash: Leash, to: string, amount: bigint, server?: rpc.Server): Promise<SignedTransfer> {
  const authorize = leashedAuthorizeEntry(leash);
  return signedTransfer({ usdc: leash.usdc, from: leash.account, to, amount, authorize: (e, v) => authorize(e, Keypair.random(), v, PASSPHRASE) }, server);
}

export interface EnforcingSimulation {
  ok: boolean;
  error?: string;
  errors: ContractError[];
  /** Resource fee of a successful simulation, in stroops: what the facilitator compares with its ceiling (plus its inclusion fee). */
  minResourceFee?: number;
  /** Contract events of a successful simulation (the facilitator accepts only the token's transfer event). */
  events?: string[];
}

/** RPC simulateTransaction of the signed transaction: auth is enforced, so __check_auth and the guard run. */
export async function simulateEnforcing(transaction: string, server = new rpc.Server(RPC_URL)): Promise<EnforcingSimulation> {
  const tx = TransactionBuilder.fromXDR(transaction, PASSPHRASE);
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationSuccess(sim)) {
    const events = humanizeEvents(sim.events)
      .filter((e) => e.type === "contract")
      .map((e) => `${e.contractId ?? "?"}:${String((e.topics as unknown[])[0])}`);
    return { ok: true, errors: [], minResourceFee: Number(sim.minResourceFee), events };
  }
  const err = "error" in sim ? sim.error : "restore needed";
  return { ok: false, error: err, errors: contractErrors("events" in sim ? sim.events : undefined) };
}
