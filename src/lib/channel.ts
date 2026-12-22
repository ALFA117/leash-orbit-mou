/**
 * One-way payment channel helpers: local commitment bytes (no RPC round trip),
 * signing/verifying vouchers, reading channel state, and the on-chain calls.
 */
import { Address, Keypair, StrKey, hash, nativeToScVal, xdr, scValToNative } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import type { Soroban, SmartAccountAuth, TxResult } from "./soroban.ts";

/**
 * XDR bytes the channel's `prepare_commitment(amount)` returns: an ScVal map
 * {amount, channel, domain: "chancmmt", network: sha256(passphrase)}.
 * Built locally it takes microseconds instead of a ~400 ms simulation.
 */
export function commitmentBytes(channel: string, amount: bigint, passphrase: string): Buffer {
  const val = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("amount"), val: nativeToScVal(amount, { type: "i128" }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("channel"), val: new Address(channel).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("domain"), val: xdr.ScVal.scvSymbol("chancmmt") }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("network"), val: xdr.ScVal.scvBytes(hash(Buffer.from(passphrase))) }),
  ]);
  return Buffer.from(val.toXdr());
}

export interface Voucher {
  channel: string;
  /** Cumulative amount in token base units. */
  amount: bigint;
  /** Ed25519 signature, hex. */
  sig: string;
}

export class CommitmentSigner {
  private readonly kp: Keypair;
  constructor(secretHex: string) {
    this.kp = Keypair.fromRawEd25519Seed(Buffer.from(secretHex, "hex"));
  }
  static random(): CommitmentSigner {
    return new CommitmentSigner(randomBytes(32).toString("hex"));
  }
  get publicHex(): string {
    return Buffer.from(this.kp.rawPublicKey()).toString("hex");
  }
  get secretHex(): string {
    return Buffer.from(this.kp.rawSecretKey()).toString("hex");
  }
  sign(channel: string, amount: bigint, passphrase: string): Voucher {
    const sig = this.kp.sign(commitmentBytes(channel, amount, passphrase));
    return { channel, amount, sig: Buffer.from(sig).toString("hex") };
  }
}

export function verifyVoucher(v: Voucher, commitmentKeyHex: string, passphrase: string): boolean {
  const kp = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(Buffer.from(commitmentKeyHex, "hex")));
  return kp.verify(commitmentBytes(v.channel, v.amount, passphrase), Buffer.from(v.sig, "hex"));
}

export interface ChannelState {
  channel: string;
  token: string;
  from: string;
  to: string;
  commitmentKey: string;
  refundWaitingPeriod: number;
  deposited: bigint;
  withdrawn: bigint;
  balance: bigint;
  closeEffectiveAt?: number;
  /** Hash of the code the contract runs. Anyone can deploy a contract that lies; this says which code it is. */
  wasmHash?: string;
}

/** Reads the channel's instance storage in one RPC call. */
export async function readChannel(sb: Soroban, channel: string): Promise<ChannelState> {
  const data = await sb.server.getContractData(channel, xdr.ScVal.scvLedgerKeyContractInstance());
  if (data.val.type !== "contractData" || data.val.contractData.val.type !== "scvContractInstance") {
    throw new Error(`${channel} is not a deployed contract`);
  }
  const exe = data.val.contractData.val.instance.executable;
  const wasmHash = exe.type === "contractExecutableWasm" ? Buffer.from(exe.wasmHash.value).toString("hex") : undefined;
  const kv = new Map<string, unknown>();
  for (const e of data.val.contractData.val.instance.storage ?? []) {
    const k = scValToNative(e.key) as unknown;
    const name = Array.isArray(k) ? String(k[0]) : String(k);
    kv.set(name, scValToNative(e.val));
  }
  const [balance, deposited, withdrawn] = (await Promise.all(
    ["balance", "deposited", "withdrawn"].map((m) => sb.read(channel, m)),
  )) as bigint[];
  const ck = kv.get("CommitmentKey") as Buffer | undefined;
  return {
    channel,
    token: String(kv.get("Token")),
    from: String(kv.get("From")),
    to: String(kv.get("To")),
    commitmentKey: ck ? Buffer.from(ck).toString("hex") : "",
    refundWaitingPeriod: Number(kv.get("RefundWaitingPeriod")),
    deposited: BigInt(deposited ?? 0),
    withdrawn: BigInt(withdrawn ?? 0),
    balance: BigInt(balance ?? 0),
    closeEffectiveAt: kv.has("CloseEffectiveAtLedger") ? Number(kv.get("CloseEffectiveAtLedger")) : undefined,
    wasmHash,
  };
}

/**
 * The address the factory will deploy for `from` and `salt`, computed the way
 * channel-guard's `channel_address` view does: the factory hashes
 * `DeploymentSaltPreimage(from, salt)` and deploys from its own address with
 * that hash as the salt. Known before the open is sent, so Pepe can write the
 * channel down first and find it again if the answer never comes back.
 */
export function channelAddress(factory: string, from: string, salt: Uint8Array, passphrase: string): string {
  const preimage = xdr.ScVal.scvVec([new Address(from).toScVal(), xdr.ScVal.scvBytes(Buffer.from(salt))]);
  const contractId = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(passphrase)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({ address: new Address(factory).toScAddress(), salt: hash(Buffer.from(preimage.toXdr())) }),
      ),
    }),
  );
  return StrKey.encodeContract(hash(Buffer.from(contractId.toXdr())));
}

export interface OpenParams {
  provider: string;
  amount: bigint;
  refundWaitingPeriod: number;
  /** Only the public key is used to open; channel-guard checks it is the pinned one. */
  commitment: { publicHex: string };
  /** Defaults to the guard's configured factory and token. */
  token?: string;
  /** 32 bytes that fix the channel's address (see `channelAddress`). Random if not given. */
  salt?: Uint8Array;
}

/** Pepe opens a channel from its smart account; channel-guard checks it. */
export async function openChannel(sb: Soroban, auth: SmartAccountAuth, p: OpenParams): Promise<{ channel: string; tx: TxResult }> {
  const salt = Buffer.from(p.salt ?? randomBytes(32));
  if (salt.length !== 32) throw new Error("a channel salt is 32 bytes");
  const token = p.token ?? sb.dep.usdc;
  const tx = await sb.invoke(
    sb.dep.factory,
    "open",
    [
      xdr.ScVal.scvBytes(salt),
      new Address(token).toScVal(),
      new Address(auth.account).toScVal(),
      xdr.ScVal.scvBytes(Buffer.from(p.commitment.publicHex, "hex")),
      new Address(p.provider).toScVal(),
      nativeToScVal(p.amount, { type: "i128" }),
      xdr.ScVal.scvU32(p.refundWaitingPeriod),
    ],
    auth,
  );
  return { channel: String(tx.returnValue), tx };
}

export function topUp(sb: Soroban, auth: SmartAccountAuth, channel: string, amount: bigint): Promise<TxResult> {
  return sb.invoke(channel, "top_up", [nativeToScVal(amount, { type: "i128" })], auth);
}

export function closeStart(sb: Soroban, auth: SmartAccountAuth, channel: string): Promise<TxResult> {
  return sb.invoke(channel, "close_start", [], auth);
}

export function refund(sb: Soroban, auth: SmartAccountAuth, channel: string): Promise<TxResult> {
  return sb.invoke(channel, "refund", [], auth);
}

/** Provider side: settle or close with a voucher. Signed by the provider as tx source. */
export function settleWith(sb: Soroban, method: "settle" | "close", v: Voucher): Promise<TxResult> {
  return sb.invoke(v.channel, method, [nativeToScVal(v.amount, { type: "i128" }), xdr.ScVal.scvBytes(Buffer.from(v.sig, "hex"))]);
}

/** Pepe sends USDC straight from the smart account (used to show the guard refusing it). */
export function directTransfer(sb: Soroban, auth: SmartAccountAuth, to: string, amount: bigint): Promise<TxResult> {
  return sb.invoke(
    sb.dep.usdc,
    "transfer",
    [new Address(auth.account).toScVal(), new Address(to).toScVal(), nativeToScVal(amount, { type: "i128" })],
    auth,
  );
}
