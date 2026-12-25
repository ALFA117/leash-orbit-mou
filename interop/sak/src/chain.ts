/**
 * Small Soroban helpers: read-only calls, contract code hashes, guard error
 * codes from diagnostic events, transaction polling and Horizon checks.
 */
import {
  Account,
  Address,
  Contract,
  type Keypair,
  Operation,
  TransactionBuilder,
  humanizeEvents,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

/** Source for keyless simulations (the SDK's own null account). */
export const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
export const HORIZON_TESTNET = "https://horizon-testnet.stellar.org";

export function explorerTx(hash: string): string {
  return `https://stellar.expert/explorer/testnet/tx/${hash}`;
}

export function explorerContract(id: string): string {
  return `https://stellar.expert/explorer/testnet/contract/${id}`;
}

/** Number of auth contexts `__check_auth` receives for this invocation tree. */
export function countContexts(inv: xdr.SorobanAuthorizedInvocation): number {
  return 1 + inv.subInvocations.reduce((n: number, s: xdr.SorobanAuthorizedInvocation) => n + countContexts(s), 0);
}

/** Credential address of an auth entry, or undefined for source-account credentials. */
export function entryAddress(entry: xdr.SorobanAuthorizationEntry): string | undefined {
  const c = entry.credentials;
  if (c.type === "sorobanCredentialsAddress") return Address.fromScAddress(c.address.address).toString();
  if (c.type === "sorobanCredentialsAddressV2") return Address.fromScAddress(c.addressV2.address).toString();
  return undefined;
}

export interface ContractErrorEvent {
  contract: string;
  code: number;
}

/**
 * Contract errors raised anywhere in the call tree, innermost first. A policy
 * failure inside `__check_auth` reaches the top level only as
 * Error(Auth, InvalidAction); the policy's own code is in these events.
 */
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

/** Read-only contract call by simulation, with no key and no transaction. */
export async function readContract(server: rpc.Server, passphrase: string, contract: string, method: string, ...args: xdr.ScVal[]): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), { fee: "100", networkPassphrase: passphrase })
    .addOperation(new Contract(contract).call(method, ...args))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${method} on ${contract}: ${sim.error}`);
  return sim.result ? scValToNative(sim.result.retval) : undefined;
}

/** Hash of the WASM a contract instance runs, read from the ledger. */
export async function contractWasmHash(server: rpc.Server, contract: string): Promise<string> {
  const data = await server.getContractData(contract, xdr.ScVal.scvLedgerKeyContractInstance());
  if (data.val.type !== "contractData" || data.val.contractData.val.type !== "scvContractInstance") {
    throw new Error(`${contract} is not a contract instance`);
  }
  const exe = data.val.contractData.val.instance.executable;
  if (exe.type !== "contractExecutableWasm") throw new Error(`${contract} does not run WASM`);
  return Buffer.from(exe.wasmHash.value).toString("hex");
}

/** Waits for a submitted transaction; throws unless it succeeded. */
export async function waitForTx(server: rpc.Server, hash: string, timeoutS = 120): Promise<rpc.Api.GetSuccessfulTransactionResponse> {
  for (let i = 0; i < timeoutS; i++) {
    const got = await server.getTransaction(hash);
    if (got.status === rpc.Api.GetTransactionStatus.SUCCESS) return got;
    if (got.status === rpc.Api.GetTransactionStatus.FAILED) throw new Error(`transaction ${hash} failed`);
    await sleep(1000);
  }
  throw new Error(`transaction ${hash} was not included in ${timeoutS} s`);
}

/** Simulates, assembles, signs with `source` and submits one contract call that needs only the source's auth. */
export async function invokeAsSource(server: rpc.Server, passphrase: string, source: Keypair, contract: string, method: string, args: xdr.ScVal[]): Promise<rpc.Api.GetSuccessfulTransactionResponse & { hash: string }> {
  const account = await server.getAccount(source.publicKey());
  const tx = new TransactionBuilder(account, { fee: "1000000", networkPassphrase: passphrase })
    .addOperation(Operation.invokeContractFunction({ contract, function: method, args }))
    .setTimeout(120)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(source);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") throw new Error(`${method} rejected: ${sent.errorResult?.toXdr("base64")}`);
  return { ...(await waitForTx(server, sent.hash)), hash: sent.hash };
}

/** True when Horizon reports the transaction as successful. */
export async function horizonSuccessful(hash: string, horizon = HORIZON_TESTNET): Promise<boolean> {
  for (let i = 0; i < 10; i++) {
    const res = await fetch(`${horizon}/transactions/${hash}`);
    if (res.ok) return ((await res.json()) as { successful?: boolean }).successful === true;
    if (res.status !== 404) throw new Error(`Horizon ${res.status} for ${hash}`);
    await sleep(2000); // Horizon can trail the RPC by a few seconds
  }
  return false;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** "1.2345678" from base units with 7 decimals (display only). */
export function usdc(units: bigint): string {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const s = `${abs / 10_000_000n}.${(abs % 10_000_000n).toString().padStart(7, "0")}`;
  return neg ? `-${s}` : s;
}
