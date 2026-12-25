/**
 * Soroban helpers: simulate, sign smart-account auth entries with an Ed25519
 * External signer (OpenZeppelin stellar-accounts 0.8), submit and wait.
 *
 * One fee account can serve several roles in one process (Pepe, the owner, the
 * attacks). The network takes one transaction per account at a time, so each
 * process runs them in turn per fee account: simulate, send, confirm, then the
 * next one. A transaction the network is too busy to take is sent again, the
 * same signed bytes, until its time bound.
 */
import {
  Account,
  Address,
  Contract,
  Keypair,
  Operation,
  type Transaction,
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

export interface SorobanOptions {
  /** RPC client to use instead of one for `dep.rpcUrl`. Tests pass a fake. */
  server?: rpc.Server;
  /** Wait between two polls of a pending transaction, in ms. Resends after TRY_AGAIN_LATER start here and double. */
  pollMs?: number;
  /**
   * With `dryRun` only: a fee account that does not exist yet is simulated with sequence 0
   * (simulation does not check the source account), so reads and dry runs need no funded account.
   */
  simulateUnfunded?: boolean;
  /** Longest one RPC request may take, in ms, when no `server` is given. Default: RPC_TIMEOUT_MS. */
  rpcTimeoutMs?: number;
  /** Seconds a transaction stays valid after it is built. Default: 120. */
  txTimeoutS?: number;
  /** Runs when a send's turn comes, before anything is read or built for it. Throwing sends nothing. */
  onTurn?: () => Promise<void> | void;
  /** Runs with the hash just before the transaction is first handed to the network. Throwing sends nothing. */
  onSubmit?: (txHash: string) => void;
}

/** Seconds a transaction stays valid after it is built, unless `txTimeoutS` says otherwise. */
const TX_TIMEOUT_S = 120;
/**
 * How long one RPC request may take. An RPC that accepts a request and never answers would otherwise
 * hold Pepe, or the provider's watcher, for good. Well below a refund wait (12 ledgers, about 60 s).
 */
export const RPC_TIMEOUT_MS = 10_000;
/** How long past its time bound a transaction is still looked for: the RPC may report the last ledgers late. */
export const CONFIRM_MARGIN_MS = 10_000;

/** Per fee account, the end of its queue in this process. */
const turns = new Map<string, Promise<void>>();

/** Runs `job` once every earlier job of the same fee account has finished, whether it worked or not. */
function inTurn<T>(account: string, job: () => Promise<T>): Promise<T> {
  const result = (turns.get(account) ?? Promise.resolve()).then(job);
  const settled = result.then(
    () => {},
    () => {},
  );
  turns.set(account, settled);
  void settled.then(() => {
    if (turns.get(account) === settled) turns.delete(account);
  });
  return result;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What an RPC says when it had no room to simulate. It is not an answer about the call. */
const RPC_BUSY = /queue (is )?full|retry later/i;
/** The requests that only read. Asking them twice changes nothing, so they may be asked again. */
const READS = new Set<PropertyKey>(["getAccount", "getContractData", "getEvents", "getLatestLedger", "getLedgerEntries", "simulateTransaction"]);

const patients = new WeakSet<rpc.Server>();

function rpcBusy(e: unknown): boolean {
  const { message, response } = (e ?? {}) as { message?: unknown; response?: { status?: unknown } };
  return RPC_BUSY.test(String(message)) || [429, 502, 503, 504].includes(Number(response?.status));
}

/**
 * The same RPC, but a read that it refuses because it is full or down for a moment (HTTP 503,
 * "preflight queue full; retry later", or "the node holds its most response bytes already; retry later") is asked again, up to `retries` times: after `waitMs`, then twice
 * that, and so on. A refusal by a contract, a missing entry and a time-out are answers, and pass as they are.
 */
function patient(server: rpc.Server, retries: number, waitMs: number): rpc.Server {
  if (patients.has(server)) return server; // already asks again: two layers would multiply the tries
  const asksAgain = new Proxy(server, {
    get(target, name) {
      const member: unknown = Reflect.get(target, name, target);
      if (typeof member !== "function") return member;
      const call = member as (...args: unknown[]) => unknown;
      if (!READS.has(name)) return call.bind(target);
      return async (...args: unknown[]) => {
        for (let n = 0; ; n++) {
          try {
            const answer = await call.apply(target, args);
            const { error } = (answer ?? {}) as { error?: unknown };
            if (n >= retries || typeof error !== "string" || !RPC_BUSY.test(error)) return answer;
          } catch (e) {
            if (n >= retries || !rpcBusy(e)) throw e;
          }
          await sleep(waitMs * 2 ** n);
        }
      };
    },
  });
  patients.add(asksAgain);
  return asksAgain;
}

/** How many ledgers past the latest one a signed authorization entry stays valid. */
export const SIGNED_VALID_LEDGERS = 60;
/**
 * The same on a dry run (simulation only). The simulation runs at the next ledger, so 1 is the
 * least it accepts; 2 leaves room for one ledger closing between reading the sequence and simulating.
 */
export const DRY_RUN_VALID_LEDGERS = 2;

export class Soroban {
  readonly server: rpc.Server;
  readonly passphrase: string;
  private readonly pollMs: number;
  private readonly simulateUnfunded: boolean;
  private readonly txTimeoutS: number;
  private readonly onTurn?: SorobanOptions["onTurn"];
  private readonly onSubmit?: SorobanOptions["onSubmit"];

  constructor(
    readonly dep: Deployment,
    readonly submitter: Keypair,
    /** Simulate with the real signatures but never send. The submitter's secret is then not needed. */
    readonly dryRun = false,
    options: SorobanOptions = {},
  ) {
    // Plain http only on this machine (a local quickstart node, or a test's fake RPC).
    const loopback = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(dep.rpcUrl);
    this.passphrase = dep.networkPassphrase;
    this.pollMs = options.pollMs ?? 1_000;
    const server = options.server ?? new rpc.Server(dep.rpcUrl, { allowHttp: loopback, timeout: options.rpcTimeoutMs ?? RPC_TIMEOUT_MS });
    // A dry run answers someone who waits (the try box), and its signatures expire soon: one more try.
    this.server = patient(server, dryRun ? 1 : 3, this.pollMs);
    this.simulateUnfunded = dryRun && Boolean(options.simulateUnfunded);
    this.txTimeoutS = options.txTimeoutS ?? TX_TIMEOUT_S;
    this.onTurn = options.onTurn;
    this.onSubmit = options.onSubmit;
  }

  /**
   * The fee account and its sequence number. rpc.Server.getAccount reports an RPC that
   * does not answer as "Account not found"; here a missing account and no answer stay apart.
   */
  private async account(): Promise<Account> {
    const id = this.submitter.publicKey();
    const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: this.submitter.xdrPublicKey() }));
    const { entries } = await this.server.getLedgerEntries(key);
    const data = entries[0]?.val;
    if (data?.type !== "account") {
      if (this.simulateUnfunded) return new Account(id, "0");
      throw new Error(`Account not found: ${id}`);
    }
    return new Account(id, data.value.seqNum.toString());
  }

  private async build(op: xdr.Operation): Promise<Transaction> {
    const source = await this.account();
    return new TransactionBuilder(source, { fee: "2000000", networkPassphrase: this.passphrase })
      .addOperation(op)
      .setTimeout(this.txTimeoutS)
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
  invoke(
    contract: string,
    method: string,
    args: xdr.ScVal[],
    auth?: SmartAccountAuth,
    extraSigners: Keypair[] = [],
    /** Changes the calls about to be signed. Only the attacks use it. */
    tamper: (entry: xdr.SorobanAuthorizationEntry) => void = () => {},
  ): Promise<TxResult> {
    const run = () => this.invokeNow(contract, method, args, auth, extraSigners, tamper);
    // A dry run sends nothing, so it needs no turn.
    if (this.dryRun) return run();
    return inTurn(this.submitter.publicKey(), async () => {
      await this.onTurn?.();
      return run();
    });
  }

  private async invokeNow(
    contract: string,
    method: string,
    args: xdr.ScVal[],
    auth: SmartAccountAuth | undefined,
    extraSigners: Keypair[],
    tamper: (entry: xdr.SorobanAuthorizationEntry) => void,
  ): Promise<TxResult> {
    let tx = await this.build(new Contract(contract).call(method, ...args));
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new SorobanError(sim.error, undefined, contractErrors(sim.events), errorNotes(sim.events));

    const entries = sim.result?.auth ?? [];
    entries.forEach(tamper);
    const { sequence } = await this.server.getLatestLedger();
    // A dry run still hands real signatures to the RPC inside the simulation request. Anyone who
    // sees that request could submit the signed entries, so on a dry run they expire two ledgers
    // ahead (about 10 s) instead of 60 (about 5 minutes).
    const validUntil = sequence + (this.dryRun ? DRY_RUN_VALID_LEDGERS : SIGNED_VALID_LEDGERS);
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

  private async submit(tx: Transaction): Promise<TxResult> {
    const txHash = Buffer.from(tx.hash()).toString("hex");
    // After its time bound the network refuses the transaction, so nothing waits longer than that.
    const validUntil = Number(tx.timeBounds?.maxTime ?? 0) * 1000 || Date.now() + this.txTimeoutS * 1000;
    this.onSubmit?.(txHash);
    await this.send(tx, txHash, validUntil);
    return this.confirm(txHash, validUntil);
  }

  /** Hands the transaction to the network. Returns once it is queued, or may already be. */
  private async send(tx: Transaction, txHash: string, validUntil: number): Promise<void> {
    let wait = this.pollMs;
    // A send that got no answer may still have reached the network.
    let maybeSent = false;
    for (;;) {
      let why: string;
      try {
        const sent = await this.server.sendTransaction(tx);
        if (sent.status === "PENDING" || sent.status === "DUPLICATE") return;
        if (sent.status === "ERROR") {
          // A copy that got through earlier makes the resend fail with txBadSeq: that copy is the answer.
          if (maybeSent && (await this.landed(txHash))) return;
          const code = txResultCode(sent.errorResult);
          // Refused at the door, and no earlier copy may be out there: this transaction was certainly not sent.
          throw new SorobanError(`send failed: ${code}`, undefined, contractErrors(sent.diagnosticEvents), errorNotes(sent.diagnosticEvents), code, !maybeSent);
        }
        // TRY_AGAIN_LATER: the network is full, or this account already has a transaction waiting.
        why = "the network kept answering TRY_AGAIN_LATER";
      } catch (e) {
        if (e instanceof SorobanError) throw e;
        maybeSent = true;
        why = `the RPC did not answer (${(e as Error).message})`;
      }
      if (Date.now() + wait >= validUntil) {
        if (maybeSent) return; // confirm() looks for it until the time bound and says what it found
        throw new SorobanError(`tx ${txHash} was not taken before its time bound: ${why}`, undefined, [], [], "TRY_AGAIN_LATER", true);
      }
      await sleep(wait);
      wait = Math.min(wait * 2, this.pollMs * 8);
    }
  }

  /** Whether the network already has a result for this transaction. */
  private async landed(txHash: string): Promise<boolean> {
    try {
      return (await this.server.getTransaction(txHash)).status !== rpc.Api.GetTransactionStatus.NOT_FOUND;
    } catch {
      return false;
    }
  }

  /** Waits until the transaction is in a ledger. RPC errors are retried: the transaction may be fine. */
  private async confirm(txHash: string, validUntil: number): Promise<TxResult> {
    let unanswered: unknown;
    /** The RPC has every ledger the transaction could be in, and none holds it. */
    let expired = false;
    for (;;) {
      try {
        const got = await this.server.getTransaction(txHash);
        unanswered = undefined;
        // In seconds. A ledger closed after the time bound cannot take it, and neither can any later one.
        expired = got.status === rpc.Api.GetTransactionStatus.NOT_FOUND && Number(got.latestLedgerCloseTime) * 1000 > validUntil;
        if (got.status === rpc.Api.GetTransactionStatus.SUCCESS) {
          return { hash: txHash, ledger: got.ledger, returnValue: got.returnValue ? scValToNative(got.returnValue) : undefined };
        }
        if (got.status === rpc.Api.GetTransactionStatus.FAILED) {
          const code = txResultCode(got.resultXdr);
          throw new SorobanError(`tx ${txHash} failed: ${code}`, txHash, contractErrors(got.diagnosticEventsXdr), errorNotes(got.diagnosticEventsXdr), code);
        }
      } catch (e) {
        if (e instanceof SorobanError) throw e;
        unanswered = e;
      }
      if (Date.now() > validUntil + CONFIRM_MARGIN_MS) {
        throw new SorobanError(
          unanswered
            ? `tx ${txHash}: the RPC stopped answering (${(unanswered as Error).message}), so it is unknown whether it was included`
            : `tx ${txHash} expired without being included`,
          txHash,
          [],
          [],
          undefined,
          false,
          expired && !unanswered,
        );
      }
      await sleep(this.pollMs);
    }
  }
}

/**
 * The network's result code, such as txBadSeq, with the operation's own code
 * for a transaction that ran and failed: "txFailed (invokeHostFunctionTrapped)".
 */
export function txResultCode(r: xdr.TransactionResult | undefined): string {
  if (!r) return "no result code";
  // A fee bump carries the inner transaction's result.
  const res = r.result.type === "txFeeBumpInnerFailed" || r.result.type === "txFeeBumpInnerSuccess" ? r.result.innerResultPair.result.result : r.result;
  const ops = res.type === "txFailed" || res.type === "txSuccess" ? res.results.map((op) => (op.type === "opInner" ? op.tr.value.type : op.type)) : [];
  const failed = ops.filter((c) => !c.endsWith("Success"));
  return failed.length ? `${res.type} (${failed.join(", ")})` : res.type;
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
    /** Why the network refused or dropped the transaction, such as txBadSeq or TRY_AGAIN_LATER. */
    readonly resultCode?: string,
    /** True when the network refused the transaction before taking it, and no earlier copy could have been taken: it was never sent. */
    readonly notSent = false,
    /** True when the transaction was handed over but its time bound passed and no ledger holds it: it did not happen and never will. */
    readonly expired = false,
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
  /**
   * True when the call certainly changed nothing: the simulation refused it, it was never sent, it ran
   * and failed, or its time ran out. False when the RPC lost track of it: then it may still have landed.
   */
  get didNothing(): boolean {
    const refusedInSimulation = !this.txHash && !this.resultCode;
    const ranAndFailed = !!this.txHash && !!this.resultCode;
    return this.notSent || this.expired || refusedInSimulation || ranAndFailed;
  }
  /** Contract that raised `contractCode`, when known. */
  get contractId(): string | undefined {
    return this.errors[0]?.contract;
  }
}

function field(key: string, val: xdr.ScVal): xdr.ScMapEntry {
  return new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
}

const u32s = (ids: number[]) => xdr.ScVal.scvVec(ids.map((id) => xdr.ScVal.scvU32(id)));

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

/** One context rule id for each context `__check_auth` will receive: here always the same rule. */
export function contextRuleIds(inv: xdr.SorobanAuthorizedInvocation, ruleId: number): number[] {
  return Array.from({ length: countContexts(inv) }, () => ruleId);
}

/**
 * What the account's Ed25519 signer signs (stellar-accounts 0.8):
 * sha256(XDR(AuthDigestPreimage{account, signature_payload, context_rule_ids})),
 * where `payload` is the Soroban authorization payload of the entry.
 */
export function smartAccountDigest(account: string, ruleIds: number[], payload: Uint8Array): Uint8Array {
  // Struct fields serialize as a map sorted by field name.
  const preimage = xdr.ScVal.scvMap([
    field("account", new Address(account).toScVal()),
    field("context_rule_ids", u32s(ruleIds)),
    field("signature_payload", xdr.ScVal.scvBytes(payload)),
  ]);
  return hash(preimage.toXdr());
}

/**
 * Signing callback for an OpenZeppelin smart account (stellar-accounts 0.8)
 * with an Ed25519 External signer. The signer signs `smartAccountDigest` and
 * the credential carries AuthPayload{context_rule_ids, signers}.
 */
export function smartAccountSigner(entry: xdr.SorobanAuthorizationEntry, auth: SmartAccountAuth) {
  const ids = contextRuleIds(entry.rootInvocation, auth.ruleId);
  return async (_preimage: xdr.HashIdPreimage, payload: Uint8Array) => {
    const kp = Keypair.fromRawEd25519Seed(Buffer.from(auth.signer.secretHex, "hex"));
    const signerKey = xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol("External"),
      new Address(auth.signer.verifier).toScVal(),
      xdr.ScVal.scvBytes(Buffer.from(auth.signer.publicHex, "hex")),
    ]);
    const signature = kp.sign(smartAccountDigest(auth.account, ids, payload));
    const signatureScVal = xdr.ScVal.scvMap([
      field("context_rule_ids", u32s(ids)),
      field("signers", xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: signerKey, val: xdr.ScVal.scvBytes(signature) })])),
    ]);
    return { signatureScVal };
  };
}
