/**
 * Soroban helpers: simulate, sign smart-account auth entries with an Ed25519
 * External signer (OpenZeppelin stellar-accounts 0.8), submit and wait.
 */
import {
  Address,
  Contract,
  Keypair,
  Operation,
  TransactionBuilder,
  authorizeEntry,
  hash,
  rpc,
  scValToNative,
  xdr,
  humanizeEvents,
} from "@stellar/stellar-sdk";
import type { Deployment } from "./config.ts";

export interface Ed25519Signer {
  /** 32-byte seed, hex. */
  secretHex: string;
  /** 32-byte public key, hex. */
  publicHex: string;
  /** Address of the Ed25519 verifier contract the account trusts. */
  verifier: string;
}

export interface SmartAccountAuth {
  account: string;
  ruleId: number;
  signer: Ed25519Signer;
}

export interface TxResult {
  hash: string;
  returnValue: unknown;
  ledger: number;
}

export class Soroban {
  readonly server: rpc.Server;
  readonly passphrase: string;

  constructor(
    readonly dep: Deployment,
    readonly submitter: Keypair,
    /** Simulate with the real signatures but never send. The submitter's secret is then not needed. */
    readonly dryRun = false,
  ) {
    this.server = new rpc.Server(dep.rpcUrl);
    this.passphrase = dep.networkPassphrase;
  }

  private async build(op: xdr.Operation): Promise<ReturnType<TransactionBuilder["build"]>> {
    const source = await this.server.getAccount(this.submitter.publicKey());
    return new TransactionBuilder(source, { fee: "2000000", networkPassphrase: this.passphrase })
      .addOperation(op)
      .setTimeout(120)
      .build();
  }

  /** Read-only call. */
  async read(contract: string, method: string, ...args: xdr.ScVal[]): Promise<unknown> {
    const tx = await this.build(new Contract(contract).call(method, ...args));
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new SorobanError(sim.error);
    return sim.result ? scValToNative(sim.result.retval) : undefined;
  }

  /** The calls that `contract.method(args)` needs signed, without sending anything. */
  async authTree(contract: string, method: string, args: xdr.ScVal[]): Promise<xdr.SorobanAuthorizedInvocation> {
    const sim = await this.server.simulateTransaction(await this.build(new Contract(contract).call(method, ...args)));
    if (rpc.Api.isSimulationError(sim)) throw new SorobanError(sim.error);
    const entry = sim.result?.auth?.[0];
    if (!entry) throw new Error(`${method} needs no authorization`);
    return entry.rootInvocation;
  }

  /**
   * Invoke `contract.method(args)`. Address auth entries for `auth.account` are
   * signed by the Ed25519 External signer under `auth.ruleId`; other auth (the
   * submitter's own) comes from the transaction source.
   */
  async invoke(
    contract: string,
    method: string,
    args: xdr.ScVal[],
    auth?: SmartAccountAuth,
    extraSigners: Keypair[] = [],
    /** Changes the calls about to be signed. Only the attacks use it. */
    tamper: (entry: xdr.SorobanAuthorizationEntry) => void = () => {},
  ): Promise<TxResult> {
    let tx = await this.build(new Contract(contract).call(method, ...args));
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new SorobanError(sim.error, undefined, contractErrors(sim.events), errorNotes(sim.events));

    const entries = sim.result?.auth ?? [];
    entries.forEach(tamper);
    const { sequence } = await this.server.getLatestLedger();
    const validUntil = sequence + 60;
    const signed = await Promise.all(
      entries.map(async (entry) => {
        const who = entryAddress(entry);
        if (!who) return entry; // source-account credentials
        if (auth && who === auth.account) {
          return authorizeEntry(entry, smartAccountSigner(entry, auth), validUntil, this.passphrase);
        }
        const kp = extraSigners.find((k) => k.publicKey() === who);
        if (kp) return authorizeEntry(entry, kp, validUntil, this.passphrase);
        throw new Error(`No signer for auth entry of ${who}`);
      }),
    );

    tx = await this.build(Operation.invokeContractFunction({ contract, function: method, args, auth: signed }));
    const sim2 = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim2)) throw new SorobanError(sim2.error, undefined, contractErrors(sim2.events), errorNotes(sim2.events));
    if (this.dryRun) return { hash: "", ledger: 0, returnValue: sim2.result ? scValToNative(sim2.result.retval) : undefined };
    const prepared = rpc.assembleTransaction(tx, sim2).build();
    prepared.sign(this.submitter);
    return this.submit(prepared);
  }

  private async submit(tx: ReturnType<TransactionBuilder["build"]>): Promise<TxResult> {
    const sent = await this.server.sendTransaction(tx);
    if (sent.status === "ERROR") throw new SorobanError(`send failed: ${sent.errorResult?.toXdr("base64")}`);
    // Wait longer than the transaction is valid (120 s): if it is not in by then, it never will be.
    for (let i = 0; i < 130; i++) {
      const got = await this.server.getTransaction(sent.hash);
      if (got.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return {
          hash: sent.hash,
          ledger: got.ledger,
          returnValue: got.returnValue ? scValToNative(got.returnValue) : undefined,
        };
      }
      if (got.status === rpc.Api.GetTransactionStatus.FAILED) throw new SorobanError(`tx ${sent.hash} failed`, sent.hash);
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new SorobanError(`tx ${sent.hash} expired without being included`, sent.hash);
  }
}

export interface ContractErrorEvent {
  contract: string;
  code: number;
}

/** Host messages attached to error events (e.g. "Contract re-entry is not allowed"). */
export function errorNotes(events: xdr.DiagnosticEvent[] | undefined): string[] {
  const out: string[] = [];
  for (const e of humanizeEvents(events ?? [])) {
    if ((e.topics as unknown[])[0] !== "error") continue;
    const d = Array.isArray(e.data) ? e.data[0] : e.data;
    if (typeof d === "string" && !out.includes(d)) out.push(d);
  }
  return out;
}

/** Contract errors raised anywhere in the call tree, innermost first (from diagnostic events). */
export function contractErrors(events: xdr.DiagnosticEvent[] | undefined): ContractErrorEvent[] {
  const out: ContractErrorEvent[] = [];
  for (const e of humanizeEvents(events ?? [])) {
    const [tag, err] = e.topics as [unknown, { type?: string; code?: number } | undefined];
    if (tag === "error" && err?.type === "contract" && typeof err.code === "number" && e.contractId) {
      if (!out.some((o) => o.contract === e.contractId && o.code === err.code)) out.push({ contract: e.contractId, code: err.code });
    }
  }
  return out;
}

export class SorobanError extends Error {
  constructor(
    message: string,
    readonly txHash?: string,
    /** Contract errors seen in the simulation, innermost first. */
    readonly errors: ContractErrorEvent[] = [],
    /** Host messages from the simulation's error events. */
    readonly notes: string[] = [],
  ) {
    super(message);
  }
  /**
   * Contract error code such as 4104. Errors raised inside `__check_auth`
   * (channel-guard) reach the top level only as Error(Auth, InvalidAction),
   * so the original code is taken from the diagnostic events.
   */
  get contractCode(): number | undefined {
    if (this.errors[0]) return this.errors[0].code;
    const m = this.message.match(/Error\(Contract, #(\d+)\)/);
    return m?.[1] ? Number(m[1]) : undefined;
  }
  /** Contract that raised `contractCode`, when known. */
  get contractId(): string | undefined {
    return this.errors[0]?.contract;
  }
}

function field(key: string, val: xdr.ScVal): xdr.ScMapEntry {
  return new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
}

/** Credential address of an auth entry, or undefined for source-account credentials. */
export function entryAddress(entry: xdr.SorobanAuthorizationEntry): string | undefined {
  const c = entry.credentials;
  if (c.type === "sorobanCredentialsAddress") return Address.fromScAddress(c.address.address).toString();
  if (c.type === "sorobanCredentialsAddressV2") return Address.fromScAddress(c.addressV2.address).toString();
  return undefined;
}

/** Number of contexts `__check_auth` will receive for this invocation tree. */
export function countContexts(inv: xdr.SorobanAuthorizedInvocation): number {
  return 1 + inv.subInvocations.reduce((n: number, s: xdr.SorobanAuthorizedInvocation) => n + countContexts(s), 0);
}

/**
 * Signing callback for an OpenZeppelin smart account (stellar-accounts 0.8)
 * with an Ed25519 External signer. The signer signs
 * sha256(XDR(AuthDigestPreimage{account, signature_payload, context_rule_ids}))
 * and the credential carries AuthPayload{context_rule_ids, signers}.
 */
export function smartAccountSigner(entry: xdr.SorobanAuthorizationEntry, auth: SmartAccountAuth) {
  const n = countContexts(entry.rootInvocation);
  const ids = () => xdr.ScVal.scvVec(Array.from({ length: n }, () => xdr.ScVal.scvU32(auth.ruleId)));
  return async (_preimage: xdr.HashIdPreimage, payload: Uint8Array) => {
    // Struct fields serialize as a map sorted by field name.
    const digestPreimage = xdr.ScVal.scvMap([
      field("account", new Address(auth.account).toScVal()),
      field("context_rule_ids", ids()),
      field("signature_payload", xdr.ScVal.scvBytes(payload)),
    ]);
    const digest = hash(Buffer.from(digestPreimage.toXdr()));
    const kp = Keypair.fromRawEd25519Seed(Buffer.from(auth.signer.secretHex, "hex"));
    const signerKey = xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol("External"),
      new Address(auth.signer.verifier).toScVal(),
      xdr.ScVal.scvBytes(Buffer.from(auth.signer.publicHex, "hex")),
    ]);
    const signatureScVal = xdr.ScVal.scvMap([
      field("context_rule_ids", ids()),
      field("signers", xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: signerKey, val: xdr.ScVal.scvBytes(kp.sign(digest)) })])),
    ]);
    return { signatureScVal };
  };
}
