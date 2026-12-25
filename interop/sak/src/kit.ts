/**
 * Smart Account Kit (0.11.1) wiring for a Node script with Ed25519 signers.
 *
 * SAK's own `createWallet` and `connectWallet` are built around a WebAuthn
 * passkey (browser) and an indexer provenance check. A Node script with an
 * Ed25519 owner therefore deploys the canonical account WASM with SAK's own
 * contract bindings (`smart-account-kit-bindings`, the client the kit uses as
 * `kit.wallet`) and attaches the kit to the new address. From then on every
 * rule change and every signature goes through SAK: `kit.rules.add`,
 * `kit.multiSigners.adminOperation` / `operation` with
 * `kit.externalSigners.addEd25519FromSecret`, and `signAuthEntryWithSigners`.
 */
import { Keypair, contract, type xdr } from "@stellar/stellar-sdk";
import {
  Ed25519Signer,
  MemoryStorage,
  SmartAccountKit,
  createEd25519Signer,
  signAuthEntryWithSigners,
  type SelectedSigner,
} from "smart-account-kit";
import { Client as AccountClient, type Signer as ContractSigner } from "smart-account-kit-bindings";
import { countContexts } from "./chain.ts";

/**
 * Canonical OpenZeppelin stellar-accounts v0.8.0 account WASM and the verifiers
 * SAK wallets use on testnet, from SAK's deployment manifest
 * docs/deployments-stellar-accounts-0.8-2026-10-25.md.
 */
export const SAK_TESTNET = {
  accountWasmHash: "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1",
  ed25519Verifier: "CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4",
  ed25519VerifierWasmHash: "60e8798db610bdaf3370d39ebda56ee1dc2c15ce1c3a9e28b528bfa24a06b477",
  webauthnVerifier: "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F",
} as const;

export interface KitOptions {
  rpcUrl: string;
  networkPassphrase: string;
  /** Pays fees and sources transactions (a fresh testnet account, never SAK's shared deployer). */
  feePayer: Keypair;
}

export function createKit(o: KitOptions): SmartAccountKit {
  return new SmartAccountKit({
    rpcUrl: o.rpcUrl,
    networkPassphrase: o.networkPassphrase,
    accountWasmHash: SAK_TESTNET.accountWasmHash,
    webauthnVerifierAddress: SAK_TESTNET.webauthnVerifier,
    ed25519VerifierAddress: SAK_TESTNET.ed25519Verifier,
    deployerSecret: o.feePayer.secret(),
    storage: new MemoryStorage(),
    // Keep external signer keys in this process only (not in localStorage).
    externalSignerStorage: memoryWalletStorage(),
    indexerUrl: false,
    horizonUrl: false,
    timeoutInSeconds: 60,
  });
}

function memoryWalletStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

/** The External signer SAK builds for an Ed25519 key on the canonical verifier. */
export function ed25519ContractSigner(publicKey: Buffer): ContractSigner {
  return createEd25519Signer(SAK_TESTNET.ed25519Verifier, publicKey) as ContractSigner;
}

export function selectedEd25519(publicKey: Buffer): SelectedSigner {
  return { type: "ed25519", ed25519PublicKey: publicKey.toString("hex"), signer: ed25519ContractSigner(publicKey) };
}

/** Deploys the canonical v0.8.0 account with one Ed25519 owner signer on its Default rule (rule 0) and no policy. */
export async function deployWallet(o: KitOptions, owner: Keypair): Promise<{ contractId: string; hash: string }> {
  const signer = contract.basicNodeSigner(o.feePayer, o.networkPassphrase);
  const tx = await AccountClient.deploy(
    { signers: [ed25519ContractSigner(Buffer.from(owner.rawPublicKey()))], policies: new Map() },
    {
      rpcUrl: o.rpcUrl,
      networkPassphrase: o.networkPassphrase,
      wasmHash: SAK_TESTNET.accountWasmHash,
      publicKey: o.feePayer.publicKey(),
      signTransaction: signer.signTransaction,
      salt: Keypair.random().rawPublicKey(),
      timeoutInSeconds: 60,
    },
  );
  const sent = await tx.signAndSend();
  const hash = sent.sendTransactionResponse?.hash;
  const contractId = (sent.result as unknown as AccountClient).options.contractId;
  if (!hash || !contractId) throw new Error("wallet deployment returned no hash or address");
  return { contractId, hash };
}

/**
 * Points the kit at an existing wallet. SAK 0.11.1 connects only through a
 * passkey credential; this calls the same internal step its connect flow ends
 * with (it sets the contract ID and creates `kit.wallet`).
 */
export function attachWallet(kit: SmartAccountKit, contractId: string, label: string): void {
  const internal = kit as unknown as { setConnectedState?: (contractId: string, credentialId: string) => void };
  if (typeof internal.setConnectedState !== "function") throw new Error("this Smart Account Kit version has no setConnectedState");
  internal.setConnectedState(contractId, label);
  if (kit.contractId !== contractId || !kit.wallet) throw new Error("the kit did not attach to the wallet");
}

/** One rule ID per auth context, all the same rule: "sign as this rule only". */
export function sameRuleForEveryContext(ruleId: number) {
  return (entry: xdr.SorobanAuthorizationEntry): number[] => Array.from({ length: countContexts(entry.rootInvocation) }, () => ruleId);
}

/**
 * Signs one smart-account auth entry with SAK's standalone signer function, for
 * the given rule and Ed25519 key. Used for the simulations that must never be sent.
 */
export async function signEntryAsRule(
  entry: xdr.SorobanAuthorizationEntry,
  key: Keypair,
  ruleId: number,
  networkPassphrase: string,
  expiration: number,
): Promise<xdr.SorobanAuthorizationEntry> {
  return signAuthEntryWithSigners(entry, [new Ed25519Signer(key, SAK_TESTNET.ed25519Verifier)], {
    networkPassphrase,
    expiration,
    contextRuleIds: sameRuleForEveryContext(ruleId)(entry),
    authDigestScheme: "preimage-v1",
  }) as Promise<xdr.SorobanAuthorizationEntry>;
}
