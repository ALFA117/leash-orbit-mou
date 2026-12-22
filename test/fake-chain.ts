/**
 * A stand-in for Soroban, enough for Pepe's channel calls: the factory's open (at the
 * address the real factory would use), top_up, close_start, refund, channel-guard's
 * `params` and its pinned voucher key check, and reading a channel back with `readChannel`.
 * Every invoke is recorded with its arguments and signer.
 */
import { Keypair, Networks, StrKey, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { AgentActors } from "../src/lib/actors.ts";
import { CommitmentSigner, channelAddress } from "../src/lib/channel.ts";
import type { Deployment } from "../src/lib/config.ts";
import { SorobanError, type SmartAccountAuth } from "../src/lib/soroban.ts";

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));

export interface FakeChannel {
  from: string;
  to: string;
  commitmentKey: string;
  deposited: bigint;
  withdrawn: bigint;
  refunded: boolean;
  closeAt?: number;
}

export interface Invoke {
  contract: string;
  method: string;
  /** Arguments as plain values (bytes as hex). */
  args: unknown[];
  signer?: SmartAccountAuth;
}

export function fakeChain(o: { pinned?: CommitmentSigner; provider?: string } = {}) {
  const dep = {
    networkPassphrase: Networks.TESTNET,
    rpcUrl: "https://rpc.invalid",
    channelWasmHash: "code",
    factory: contract(1),
    channelGuard: contract(2),
    pepeAccount: contract(3),
    usdc: contract(4),
    agentRuleId: 1,
    provider: o.provider ?? Keypair.random().publicKey(),
    provider2: Keypair.random().publicKey(),
  } as unknown as Deployment;
  const chain = {
    dep,
    pinned: (o.pinned ?? CommitmentSigner.random()).publicHex,
    channels: new Map<string, FakeChannel>(),
    invokes: [] as Invoke[],
    ledger: 100,
    /** Runs before an invoke takes effect; throw to refuse it. */
    before: (_i: Invoke): void => {},
    /** Runs after an invoke took effect; throw to lose its answer. */
    after: (_i: Invoke): void => {},
    hex: (v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v),
  };
  const guardError = (code: number) => new SorobanError(`HostError: Error(Auth, InvalidAction) (#${code})`, undefined, [{ contract: dep.channelGuard, code }]);
  let txs = 0;
  const sb = {
    dep,
    passphrase: Networks.TESTNET,
    server: {
      async getContractData(id: string) {
        const c = chain.channels.get(id);
        if (!c) throw Object.assign(new Error(`contract ${id} not found`), { code: 404 });
        const entry = (k: string, v: xdr.ScVal) => ({ key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(k)]), val: v });
        const storage = [
          entry("CommitmentKey", xdr.ScVal.scvBytes(Buffer.from(c.commitmentKey, "hex"))),
          entry("From", nativeToScVal(c.from, { type: "address" })),
          entry("To", nativeToScVal(c.to, { type: "address" })),
          entry("RefundWaitingPeriod", xdr.ScVal.scvU32(12)),
          ...(c.closeAt !== undefined ? [entry("CloseEffectiveAtLedger", xdr.ScVal.scvU32(c.closeAt))] : []),
        ];
        return { val: { type: "contractData", contractData: { val: { type: "scvContractInstance", instance: { executable: { type: "stellarAsset" }, storage } } } } };
      },
      async getLatestLedger() {
        // Every look at the ledger moves time on, so waits end.
        chain.ledger += 5;
        return { sequence: chain.ledger };
      },
    },
    async read(id: string, method: string, ...args: xdr.ScVal[]): Promise<unknown> {
      if (id === dep.channelGuard && method === "params") return { commitment_key: Buffer.from(chain.pinned, "hex"), daily_limit: 50_000_000n, providers: [] };
      if (id === dep.usdc && method === "balance") return 0n;
      const c = chain.channels.get(id);
      if (!c) throw new Error(`no ${method} on ${id} (${args.length} args)`);
      const balance = c.refunded ? 0n : c.deposited - c.withdrawn;
      return { balance, deposited: c.deposited, withdrawn: c.withdrawn }[method];
    },
    async invoke(id: string, method: string, raw: xdr.ScVal[], signer?: SmartAccountAuth) {
      const i: Invoke = { contract: id, method, args: raw.map((a) => chain.hex(scValToNative(a))), signer };
      chain.invokes.push(i);
      chain.before(i);
      let returnValue: unknown;
      if (id === dep.factory && method === "open") {
        const [salt, , from, key, to, amount] = raw.map((a) => scValToNative(a)) as [Uint8Array, string, string, Uint8Array, string, bigint];
        // channel-guard's check: only the pinned voucher key.
        if (Buffer.from(key).toString("hex") !== chain.pinned) throw guardError(4115);
        returnValue = channelAddress(dep.factory, from, salt, Networks.TESTNET);
        chain.channels.set(returnValue as string, { from, to, commitmentKey: Buffer.from(key).toString("hex"), deposited: amount, withdrawn: 0n, refunded: false });
      } else {
        const c = chain.channels.get(id);
        if (!c) throw new SorobanError(`no contract ${id}`);
        if (method === "top_up") c.deposited += scValToNative(raw[0]!) as bigint;
        else if (method === "close_start") c.closeAt = chain.ledger + 12;
        else if (method === "refund") c.refunded = true;
        else throw new Error(`the fake chain has no ${method}`);
      }
      chain.after(i);
      return { hash: (++txs).toString(16).padStart(64, "0"), ledger: chain.ledger, returnValue };
    },
  };
  const actors = (commitment: CommitmentSigner): AgentActors =>
    ({ dep, sb, agent: { account: dep.pepeAccount, ruleId: 1, signer: { secretHex: "", publicHex: "", verifier: "" } }, commitment }) as unknown as AgentActors;
  return { chain, sb, dep, actors };
}
