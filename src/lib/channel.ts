/**
 * One-way payment channel helpers: local commitment bytes (no RPC round trip),
 * signing/verifying vouchers, reading channel state, and the on-chain calls.
 */
import { Address, Keypair, StrKey, hash, nativeToScVal, xdr, scValToNative } from "@stellar/stellar-sdk";
import { createPublicKey, randomBytes, verify as cryptoVerify } from "node:crypto";
import type { Soroban, SmartAccountAuth, TxResult } from "./soroban.ts";

/**
 * XDR bytes the channel's `prepare_commitment(amount)` returns: an ScVal map
 * {amount, channel, domain: "chancmmt", network: sha256(passphrase)}.
 * Built locally, with no RPC simulation per payment (the MPP SDK main does the
 * same since #64). Signing a voucher takes about 1 ms.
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
  /** Answers a provider's challenge: proof, for this one connection, of who holds the channel's voucher key. */
  prove(channel: string, nonce: string, passphrase: string): string {
    return Buffer.from(this.kp.sign(proofBytes(channel, nonce, passphrase))).toString("hex");
  }
}

/**
 * What `prove` signs. Plain text, so it can never be read as a voucher: a voucher's bytes are XDR and
 * start with a zero byte.
 */
function proofBytes(channel: string, nonce: string, passphrase: string): Buffer {
  return Buffer.from(`leash-orbit-mou voucher key proof\n${passphrase}\n${channel}\n${nonce}`);
}

/** DER prefix of an ed25519 SubjectPublicKeyInfo; the 32 raw key bytes follow. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
/** Order of the ed25519 prime-order subgroup (RFC 8032 section 5.1, L). */
const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n;
/**
 * Every encoding of a small-order point (order 1, 2, 4 or 8), sign bit cleared: the five canonical
 * ones and the non-canonical y = p and y = p + 1. The same list libsodium blocks.
 */
const SMALL_ORDER = [
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
];
function isSmallOrderEncoding(point: Buffer): boolean {
  const p = Buffer.from(point);
  p[31] = p[31]! & 0x7f;
  return SMALL_ORDER.includes(p.toString("hex"));
}

/**
 * Checks a voucher with the rules the channel contract applies (the Soroban host's
 * ed25519 `verify_strict`), so the provider never counts as paid a voucher the chain would refuse
 * at close. A cofactored check (stellar-sdk's Keypair.verify) accepts signatures whose nonce point
 * has a small-order component; the host rejects them. Here:
 * - node:crypto (OpenSSL) checks S < L and the group equation without clearing the cofactor, and
 *   compares the nonce point's encoding byte for byte;
 * - the nonce point and the key must not be small-order, as verify_strict and the MPP SDK's
 *   verifyStrict also require.
 * Malformed input yields false.
 */
export function verifyVoucher(v: Voucher, commitmentKeyHex: string, passphrase: string): boolean {
  return verifyStrict(() => commitmentBytes(v.channel, v.amount, passphrase), v.sig, commitmentKeyHex);
}

/** Checks the answer to a challenge, with the same rules as a voucher. */
export function verifyProof(channel: string, nonce: string, sig: string, commitmentKeyHex: string, passphrase: string): boolean {
  return verifyStrict(() => proofBytes(channel, nonce, passphrase), sig, commitmentKeyHex);
}

function verifyStrict(bytes: () => Buffer, sigHex: string, commitmentKeyHex: string): boolean {
  const key = Buffer.from(commitmentKeyHex, "hex");
  const sig = Buffer.from(sigHex, "hex");
  if (key.length !== 32 || sig.length !== 64 || !/^[0-9a-f]{128}$/i.test(sigHex)) return false;
  if (isSmallOrderEncoding(key) || isSmallOrderEncoding(sig.subarray(0, 32))) return false;
  let s = 0n;
  for (let i = 63; i >= 32; i--) s = (s << 8n) | BigInt(sig[i]!);
  if (s >= ED25519_L) return false;
  try {
    const pub = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, key]), format: "der", type: "spki" });
    return cryptoVerify(null, bytes(), pub, sig);
  } catch {
    return false;
  }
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

/** What `readChannel` needs of a `Soroban`. */
export interface ChannelReader {
  read: Soroban["read"];
  server: Pick<Soroban["server"], "getContractData">;
}

/** Reads the channel's instance storage in one RPC call. */
export async function readChannel(sb: ChannelReader, channel: string): Promise<ChannelState> {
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

/** `check` sees each authorization entry before it is signed; throwing stops the call. */
export function closeStart(sb: Pick<Soroban, "invoke">, auth: SmartAccountAuth, channel: string, check?: (entry: xdr.SorobanAuthorizationEntry) => void): Promise<TxResult> {
  return sb.invoke(channel, "close_start", [], auth, [], check);
}

export function refund(sb: Pick<Soroban, "invoke">, auth: SmartAccountAuth, channel: string, check?: (entry: xdr.SorobanAuthorizationEntry) => void): Promise<TxResult> {
  return sb.invoke(channel, "refund", [], auth, [], check);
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
