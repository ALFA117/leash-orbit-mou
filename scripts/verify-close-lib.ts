/**
 * Checks a channel close from the public record, for `pnpm verify-close` (scripts/verify-close.ts)
 * and `pnpm verify-live`.
 *
 * A provider cashes a channel with `close(amount, sig)`: `amount` is the last voucher (the cumulative
 * total Pepe signed, in token base units) and `sig` is Pepe's ed25519 signature over the commitment
 * bytes. Both are arguments of the transaction, so the last voucher is public. This file:
 * - decodes `amount` and `sig` from the close transaction's envelope;
 * - finds the voucher key on the chain (the channel's own storage, the open call, channel-guard's records),
 *   and checks that those records come from the deployed channel-guard and the code it runs;
 * - rebuilds the commitment bytes the channel contract checks (src/lib/channel.ts `commitmentBytes`,
 *   the XDR of `Commitment {amount, channel, domain: "chancmmt", network}` in contracts/channel) and
 *   verifies the signature with the host's strict rules (`verifyVoucher`);
 * - ties the channel to its open (the address follows from factory, funder and salt) and reads where
 *   the money went.
 *
 * `verifyClose` is pure (no network), so the tests run it on a saved copy of the transactions.
 * `fetchEvidence` reads Horizon and Soroban RPC; it signs nothing and needs no keys.
 */
import { Account, Address, Asset, Contract, Keypair, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { channelAddress, commitmentBytes, verifyVoucher } from "../src/lib/channel.ts";
import { LIST_PRICE } from "../src/lib/protocol.ts";

/** One transaction as the public record holds it. All strings, so it can be saved as JSON. */
export interface RawTx {
  hash: string;
  successful?: boolean;
  ledger?: number;
  createdAt?: string;
  /** Base64 TransactionEnvelope (Horizon `envelope_xdr` or RPC `envelopeXdr`). */
  envelopeXdr: string;
  /** Base64 TransactionMeta from RPC `getTransaction`. Only inside RPC retention (about 7 days on testnet). */
  resultMetaXdr?: string;
  /** Horizon's `asset_balance_changes` of the operation (kept for the full history). `asset` is "CODE:ISSUER". */
  balanceChanges?: { from: string; to: string; amount: string; asset?: string }[];
}

export interface RawEvidence {
  /** Network passphrase. */
  network: string;
  close: RawTx;
  /** The `factory.open` that created the channel, and where its hash came from. */
  open?: RawTx & { hashFrom: string };
  /** Base64 LedgerEntryData of the channel's contract instance (its storage). */
  channelEntryXdr?: string;
  /** channel-guard's records about this channel, and where the guard's address came from. */
  guard?: { address: string; addressFrom: string; ruleId?: number; channelInfoXdr?: string; paramsXdr?: string; instanceXdr?: string };
  /** Hex of what the channel's own `prepare_commitment(amount)` returned (a read-only simulation). */
  contractCommitmentHex?: string;
}

export interface Check {
  ok: boolean;
  what: string;
}

export interface Facts {
  closeHash: string;
  channel?: string;
  amount?: bigint;
  sig?: string;
  commitmentKey?: string;
  funder?: string;
  provider?: string;
  deposit?: bigint;
  toProvider?: bigint;
  toFunder?: bigint;
  channelWasm?: string;
  /** The channel-guard whose records were read, and the code it runs. */
  guard?: string;
  guardWasm?: string;
}

export interface Report {
  checks: Check[];
  /** What could not be checked, and why. Not failures. */
  notes: string[];
  facts: Facts;
  /** Human-readable summary, one line each. */
  lines: string[];
}

/**
 * The code of the deployed channel-guard v6 (deployments/testnet.json channelGuard), built from
 * contracts/channel-guard. interop/sak/result-testnet.v6.json records the same hash; a test keeps them equal.
 */
export const CHANNEL_GUARD_V6_WASM = "34140a6b7b5c9a6eb9dfb4c707e05a309b476776497ab9fc26a3a82ea963fc5f";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** The JSON form of a stellar-sdk 17 XDR object (bigints as strings). */
const toJson = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

/** 308000n -> "0.0308" (7 decimals, trailing zeros cut). */
export function usdc(units: bigint): string {
  const neg = units < 0n;
  const v = neg ? -units : units;
  const frac = (v % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${v / 10_000_000n}${frac ? `.${frac}` : ""}`;
}

/** Horizon's "0.0308000" -> 308000n. */
export function parseUsdc(text: string): bigint {
  const m = text.match(/^(\d+)(?:\.(\d{1,7}))?$/);
  if (!m) throw new Error(`not an amount: ${text}`);
  return BigInt(m[1]!) * 10_000_000n + BigInt((m[2] ?? "").padEnd(7, "0"));
}

/** An ScVal in its JSON form as a plain value: i128/u32 as bigint/number, bytes as hex, address as strkey. */
function scv(v: unknown): unknown {
  const o = obj(v);
  if (!o) return v;
  if ("i128" in o) return BigInt(String(o.i128));
  if ("u32" in o) return Number(o.u32);
  if ("bytes" in o) return String(o.bytes);
  if ("address" in o) return String(o.address);
  if ("symbol" in o) return String(o.symbol);
  if ("string" in o) return String(o.string);
  if ("map" in o) {
    const out: Record<string, unknown> = {};
    for (const e of arr(o.map)) out[String(scv(obj(e)?.key))] = scv(obj(e)?.val);
    return out;
  }
  if ("vec" in o) return arr(o.vec).map(scv);
  return v;
}

export interface ContractCall {
  source: string;
  contract: string;
  fn: string;
  args: unknown[];
}

/** The single contract call a transaction envelope makes (inside a fee bump too), or undefined. */
export function contractCall(envelopeXdr: string): ContractCall | undefined {
  const env = obj(toJson(xdr.TransactionEnvelope.fromXDR(envelopeXdr, "base64")));
  const bump = obj(env?.tx_fee_bump);
  const inner = bump ? obj(obj(obj(obj(bump.tx)?.inner_tx)?.tx)?.tx) : obj(obj(env?.tx)?.tx);
  const ops = arr(inner?.operations);
  if (ops.length !== 1) return undefined;
  const call = obj(obj(obj(obj(obj(ops[0])?.body)?.invoke_host_function)?.host_function)?.invoke_contract);
  if (!call) return undefined;
  const opSource = obj(ops[0])?.source_account;
  return {
    source: String(opSource ?? inner?.source_account),
    contract: String(call.contract_address),
    fn: String(call.function_name),
    args: arr(call.args).map(scv),
  };
}

/** Hash of a transaction envelope on a network: what explorers and Horizon call the transaction hash. */
export function envelopeHash(envelopeXdr: string, passphrase: string): string {
  return Buffer.from(TransactionBuilder.fromXDR(envelopeXdr, passphrase).hash()).toString("hex");
}

export interface ContractEvent {
  contract: string;
  topics: unknown[];
  data: unknown;
}

/** The contract events of a transaction's (single) operation, from its result meta (v3 or v4). */
export function metaEvents(resultMetaXdr: string): ContractEvent[] {
  const m = obj(toJson(xdr.TransactionMeta.fromXDR(resultMetaXdr, "base64")));
  const v4 = obj(m?.v4);
  const raw = v4 ? arr(obj(arr(v4.operations)[0])?.events) : arr(obj(obj(m?.v3)?.soroban_meta)?.events);
  return raw.map((e) => {
    const body = obj(obj(obj(e)?.body)?.v0);
    return { contract: String(obj(e)?.contract_id), topics: arr(body?.topics).map(scv), data: scv(body?.data) };
  });
}

/** The value a transaction's contract call returned, from its result meta. */
export function metaReturn(resultMetaXdr: string): unknown {
  const m = obj(toJson(xdr.TransactionMeta.fromXDR(resultMetaXdr, "base64")));
  const sm = obj(obj(m?.v4)?.soroban_meta) ?? obj(obj(m?.v3)?.soroban_meta);
  return scv(sm?.return_value);
}

/** A contract data entry's value (instance storage as a name -> value map), from base64 LedgerEntryData. */
export function entryValue(entryXdr: string): { wasm?: string; storage?: Record<string, unknown>; value?: unknown } {
  const d = obj(obj(toJson(xdr.LedgerEntryData.fromXDR(entryXdr, "base64")))?.contract_data);
  const inst = obj(obj(d?.val)?.contract_instance);
  if (!inst) return { value: scv(d?.val) };
  const storage: Record<string, unknown> = {};
  for (const e of arr(inst.storage)) {
    const k = scv(obj(e)?.key);
    storage[String(Array.isArray(k) ? k[0] : k)] = scv(obj(e)?.val);
  }
  const wasm = obj(inst.executable)?.wasm;
  return { wasm: typeof wasm === "string" ? wasm : undefined, storage };
}

/** The token contract of a Horizon asset ("CODE:ISSUER" or "native"): its Stellar Asset Contract address. */
export function assetContract(asset: string, passphrase: string): string {
  const [code, issuer] = asset.split(":");
  return (asset === "native" ? Asset.native() : new Asset(code!, issuer)).contractId(passphrase);
}

/**
 * Transfers of `token` out of `from`, from the close's events or else Horizon's balance changes.
 * With no token known, every transfer out of `from` counts.
 */
function transfers(close: RawTx, from: string, token: string | undefined, passphrase: string): { to: string; amount: bigint; source: string }[] {
  if (close.resultMetaXdr) {
    return metaEvents(close.resultMetaXdr)
      .filter((e) => e.topics[0] === "transfer" && e.topics[1] === from && (!token || e.contract === token))
      .map((e) => ({
        to: String(e.topics[2]),
        amount: typeof e.data === "bigint" ? e.data : BigInt(String((e.data as Record<string, unknown>)?.amount ?? 0)),
        source: "the close's token events (RPC)",
      }));
  }
  return (close.balanceChanges ?? [])
    .filter((c) => c.from === from && (!token || !c.asset || assetContract(c.asset, passphrase) === token))
    .map((c) => ({ to: c.to, amount: parseUsdc(c.amount), source: "Horizon's balance changes" }));
}

const short = (s: string | undefined) => (s ? `${s.slice(0, 8)}…` : "?");

export interface VerifyOptions {
  /** Price per token in base units, to show the amount as tokens. Defaults to the list price. */
  pricePerToken?: bigint;
  /** The wasm hash payment channels must run (deployments/testnet.json channelWasmHash). */
  channelWasm?: string;
  /** The deployed channel-guard (deployments/testnet.json channelGuard). */
  channelGuard?: string;
  /** The wasm hash the deployed channel-guard must run. */
  guardWasm?: string;
}

/** Checks a channel close against everything in `ev`. Pure: no network. */
export function verifyClose(ev: RawEvidence, opts: VerifyOptions = {}): Report {
  const checks: Check[] = [];
  const notes: string[] = [];
  const lines: string[] = [];
  const facts: Facts = { closeHash: ev.close.hash };
  const ok = (cond: unknown, what: string) => {
    checks.push({ ok: Boolean(cond), what });
    return Boolean(cond);
  };
  const done = () => ({ checks, notes, facts, lines });
  const p = ev.network;

  // 1. The transaction is the one asked for, it succeeded, and it is a channel close with a voucher.
  ok(envelopeHash(ev.close.envelopeXdr, p) === ev.close.hash, `the envelope hashes to the close transaction ${short(ev.close.hash)}`);
  if (ev.close.successful !== undefined) ok(ev.close.successful, "the close transaction succeeded");
  const call = contractCall(ev.close.envelopeXdr);
  const isClose = call && (call.fn === "close" || call.fn === "settle") && typeof call.args[0] === "bigint" && /^[0-9a-f]{128}$/.test(String(call.args[1]));
  if (!ok(isClose, `it calls close(amount, sig) or settle(amount, sig) on a channel${call ? ` (it calls ${call.fn})` : ""}`) || !call) return done();
  const channel = call.contract;
  const amount = call.args[0] as bigint;
  const sig = String(call.args[1]);
  Object.assign(facts, { channel, amount, sig });
  lines.push(`close ${ev.close.hash}${ev.close.createdAt ? ` (${ev.close.createdAt}, ledger ${ev.close.ledger})` : ""}`);
  lines.push(`  ${call.fn} on channel ${channel}, sent by ${call.source}`);
  lines.push(`  voucher amount: ${amount} base units = ${usdc(amount)} USDC`);
  lines.push(`  voucher signature: ${sig}`);
  const price = opts.pricePerToken ?? LIST_PRICE;
  if (amount % price === 0n) lines.push(`  at ${price} base units (${usdc(price)} USDC) a token, that pays for ${amount / price} tokens (the price is off-chain)`);

  // 2. The voucher key, from every place the chain records it. They must agree.
  const keys: { key: string; from: string }[] = [];
  let pinnedNow: { key: string; ruleId?: number } | undefined;
  let funder: string | undefined;
  let provider: string | undefined;
  let token: string | undefined;
  if (ev.channelEntryXdr) {
    const { wasm, storage } = entryValue(ev.channelEntryXdr);
    if (storage?.CommitmentKey) keys.push({ key: String(storage.CommitmentKey), from: "the channel's storage (the key close() checks)" });
    funder = storage?.From as string | undefined;
    provider = storage?.To as string | undefined;
    token = storage?.Token as string | undefined;
    facts.channelWasm = wasm;
    if (opts.channelWasm) ok(wasm === opts.channelWasm, `the channel runs the payment channel code ${short(opts.channelWasm)} (it runs ${short(wasm)})`);
  } else notes.push("the channel's storage was not read");

  let deposit: bigint | undefined;
  if (ev.open) {
    const o = contractCall(ev.open.envelopeXdr);
    ok(envelopeHash(ev.open.envelopeXdr, p) === ev.open.hash, `the open envelope hashes to ${short(ev.open.hash)} (hash from ${ev.open.hashFrom})`);
    if (ev.open.successful !== undefined) ok(ev.open.successful, "the open transaction succeeded");
    if (ok(o?.fn === "open" && o.args.length === 7, "the open transaction calls factory.open(salt, token, from, commitment_key, to, amount, wait)") && o) {
      const [salt, oToken, from, key, to, dep] = o.args as [string, string, string, string, string, bigint];
      keys.push({ key, from: "the open call's commitment_key argument" });
      deposit = dep;
      ok(channelAddress(o.contract, from, Buffer.from(salt, "hex"), p) === channel, `the factory ${short(o.contract)} deploys funder ${short(from)} with salt ${salt.slice(0, 8)}… at exactly this channel`);
      if (funder) ok(funder === from, "the open's funder is the channel's funder");
      if (provider) ok(provider === to, "the open's recipient is the channel's recipient");
      if (token) ok(token === oToken, "the open's token is the channel's token");
      funder ??= from;
      provider ??= to;
      token ??= oToken;
      lines.push(`open ${ev.open.hash}${ev.open.createdAt ? ` (${ev.open.createdAt})` : ""}`);
      lines.push(`  factory.open: ${usdc(dep)} USDC from ${from} to ${to}`);
      if (ev.open.resultMetaXdr) {
        ok(metaReturn(ev.open.resultMetaXdr) === channel, "the open returned this channel's address");
        const events = metaEvents(ev.open.resultMetaXdr);
        const deposited = events.find((e) => e.contract === oToken && e.topics[0] === "transfer" && e.topics[1] === from && e.topics[2] === channel);
        ok(deposited && deposited.data === dep, `the open moved the ${usdc(dep)} USDC deposit from the funder into the channel (token transfer event)`);
        const opened = events.find((e) => e.contract === channel && e.topics[0] === "open");
        const od = (opened?.data ?? {}) as Record<string, unknown>;
        const sameOpen = opened && od.from === from && od.to === to && od.amount === dep && od.token === oToken;
        if (ok(sameOpen, "the channel's constructor emitted its open event in the open transaction, with the same funder, recipient, token and deposit") && opened) {
          keys.push({ key: String((opened.data as Record<string, unknown>).commitment_key), from: "the channel's open event" });
        }
      } else notes.push("the open's result meta is outside RPC retention: its events were not read");
    }
  } else notes.push("no open transaction given (pass --open <hash>)");

  if (ev.guard) {
    const g = ev.guard;
    facts.guard = g.address;
    lines.push(`channel-guard ${g.address} (address from ${g.addressFrom}${g.ruleId !== undefined ? `, rule ${g.ruleId}` : ""})`);
    const deployed = opts.channelGuard !== undefined && g.address === opts.channelGuard;
    if (opts.channelGuard !== undefined && g.addressFrom !== "deployments/testnet.json") {
      if (deployed) ok(true, `the open's channel_approved came from the deployed channel-guard ${short(opts.channelGuard)} (deployments/testnet.json)`);
      else notes.push(`channel_approved came from channel-guard ${short(g.address)}, not the deployed one ${short(opts.channelGuard)}: another deployment of channel-guard`);
    }
    if (g.instanceXdr) {
      const wasm = entryValue(g.instanceXdr).wasm;
      facts.guardWasm = wasm;
      lines.push(`  it runs wasm ${wasm}`);
      if (deployed && opts.guardWasm) ok(wasm === opts.guardWasm, `channel-guard runs the deployed code ${short(opts.guardWasm)} (it runs ${short(wasm)})`);
    } else notes.push(`channel-guard ${short(g.address)}'s contract instance was not read: the code it runs was not checked`);
  }
  if (ev.guard?.channelInfoXdr) {
    const info = entryValue(ev.guard.channelInfoXdr).value as Record<string, unknown>;
    keys.push({ key: String(info.commitment_key), from: `channel-guard ${short(ev.guard.address)}'s record of the channel` });
    if (provider) ok(info.provider === provider, "channel-guard recorded the same provider");
    if (ev.guard.paramsXdr) {
      const params = entryValue(ev.guard.paramsXdr).value as Record<string, unknown>;
      // The key pinned now can change later (set_commitment_key), so a difference is a note, not a failure.
      pinnedNow = { key: String(params.commitment_key), ruleId: ev.guard.ruleId };
      if (funder) {
        ok(
          channelAddress(String(params.factory), funder, Buffer.from(String(info.salt), "hex"), p) === channel,
          "channel-guard's recorded salt and pinned factory give exactly this channel's address",
        );
      }
    }
  } else if (ev.guard) notes.push(`channel-guard ${short(ev.guard.address)} has no record of this channel (or it was not read): the key is checked only against the channel and the open`);
  else notes.push("channel-guard's records were not read (no channel_approved event in the open, and the funder is not the deployed account): the key is checked only against the channel and the open");

  const key = keys[0]?.key;
  if (!ok(key, "a voucher key was found on the chain") || !key) return done();
  facts.commitmentKey = key;
  for (const k of keys.slice(1)) ok(k.key === key, `${k.from} is the same key (${k.key.slice(0, 8)}…)`);
  lines.push(`voucher key ${key}`);
  for (const k of keys) lines.push(`  from ${k.from}`);
  if (pinnedNow) {
    const what = `the voucher key channel-guard pins now (rule ${pinnedNow.ruleId})`;
    if (pinnedNow.key === key) {
      ok(true, `${what} is the same key (${key.slice(0, 8)}…)`);
      lines.push(`  from ${what}`);
    } else notes.push(`${what} is ${pinnedNow.key.slice(0, 8)}…, not the key of this channel: the owner has changed the voucher key since (set_commitment_key); the channel keeps the key it was opened with`);
  }

  // 3. The signature, checked over the bytes the channel contract builds.
  const bytes = commitmentBytes(channel, amount, p);
  if (ev.contractCommitmentHex !== undefined) {
    ok(ev.contractCommitmentHex === bytes.toString("hex"), "the channel's own prepare_commitment(amount) returns the same bytes we rebuilt");
  } else notes.push("the channel's prepare_commitment(amount) was not simulated (offline, or the simulation failed)");
  ok(verifyVoucher({ channel, amount, sig }, key, p), `the signature is a valid ed25519 signature by the voucher key over Commitment {amount: ${amount}, channel, domain: "chancmmt", network}`);
  lines.push(`commitment bytes (${bytes.length}): ${bytes.toString("hex")}`);

  // 4. Who sent it and where the money went.
  if (provider) ok(call.source === provider, `the close was sent by the channel's recipient ${short(provider)}`);
  const out = transfers(ev.close, channel, token, p);
  if (out.length) {
    const toProvider = out.filter((t) => t.to === provider).reduce((s, t) => s + t.amount, 0n);
    const toFunder = out.filter((t) => t.to === funder).reduce((s, t) => s + t.amount, 0n);
    Object.assign(facts, { toProvider, toFunder, funder, provider, deposit });
    ok(toProvider === amount, `the provider received the full voucher, ${usdc(amount)} USDC (it received ${usdc(toProvider)}; less would mean an earlier settle)`);
    ok(out.every((t) => t.to === provider || t.to === funder), "nothing left the channel for anyone but the provider and the funder");
    lines.push(`money (from ${out[0]!.source})`);
    lines.push(`  to the provider ${provider}: ${usdc(toProvider)} USDC`);
    lines.push(`  back to the funder ${funder}: ${usdc(toFunder)} USDC`);
    if (deposit !== undefined) {
      if (toProvider + toFunder === deposit) ok(true, `provider + funder = the ${usdc(deposit)} USDC deposit: the channel is empty`);
      else notes.push(`provider + funder (${usdc(toProvider + toFunder)}) differs from the open's deposit (${usdc(deposit)}): a top_up or settle happened in between`);
    }
  } else notes.push("no transfer record for the close (no RPC meta and no Horizon balance changes)");
  Object.assign(facts, { funder, provider, deposit });
  return done();
}

export interface FetchOptions {
  passphrase: string;
  rpcUrl: string;
  horizonUrl: string;
  /** Hash of the open transaction, and where it came from. */
  open?: { hash: string; from: string };
  /** Used when the open's events are not available: the guard, account and rule to read. */
  guardFallback?: GuardChoice;
  /** An RPC client to reuse. */
  server?: rpc.Server;
}

const get = (url: string) => fetch(url, { signal: AbortSignal.timeout(20_000) });

async function rpcCall(url: string, method: string, params: unknown): Promise<Json | undefined> {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(20_000),
  });
  return r.ok ? obj(((await r.json()) as Json).result) : undefined;
}

/** One transaction from Horizon (kept for good) and, inside retention, its result meta from RPC. */
export async function fetchTx(hash: string, o: FetchOptions): Promise<RawTx> {
  const [h, ops, r] = await Promise.all([
    get(`${o.horizonUrl}/transactions/${hash}`).then((x) => (x.ok ? (x.json() as Promise<Json>) : undefined)),
    get(`${o.horizonUrl}/transactions/${hash}/operations`).then((x) => (x.ok ? (x.json() as Promise<Json>) : undefined)),
    rpcCall(o.rpcUrl, "getTransaction", { hash }),
  ]);
  const found = r?.status === "SUCCESS" || r?.status === "FAILED";
  const envelopeXdr = (h?.envelope_xdr ?? (found ? r?.envelopeXdr : undefined)) as string | undefined;
  if (!envelopeXdr) throw new Error(`transaction ${hash} was found neither on Horizon nor on RPC`);
  const op = obj(arr(obj(ops?._embedded)?.records)[0]);
  const changes = arr(op?.asset_balance_changes).map((c) => {
    const x = obj(c)!;
    const asset = x.asset_type === "native" ? "native" : x.asset_code ? `${String(x.asset_code)}:${String(x.asset_issuer)}` : undefined;
    return { from: String(x.from), to: String(x.to), amount: String(x.amount), ...(asset ? { asset } : {}) };
  });
  return {
    hash,
    successful: h ? h.successful === true : found ? r?.status === "SUCCESS" : undefined,
    ledger: Number(h?.ledger ?? r?.ledger),
    createdAt: h ? String(h.created_at) : undefined,
    envelopeXdr,
    ...(found && typeof r?.resultMetaXdr === "string" ? { resultMetaXdr: r.resultMetaXdr } : {}),
    ...(op ? { balanceChanges: changes } : {}),
  };
}

const dataKey = (contract: string, key: xdr.ScVal) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({ contract: new Address(contract).toScAddress(), key, durability: xdr.ContractDataDurability.persistent }),
  );

async function readEntry(server: rpc.Server, key: xdr.LedgerKey): Promise<string | undefined> {
  const r = await server.getLedgerEntries(key);
  return r.entries[0]?.val.toXDR("base64");
}

export interface GuardChoice {
  address: string;
  account: string;
  ruleId: number;
  from: string;
}

/**
 * Which channel-guard records to read for a channel. First choice: the contract that emitted
 * `channel_approved` for this channel in the open (topics: name, account, rule). After RPC retention the
 * open's events are gone, so the fallback (the deployed guard and account) is used, but only when the
 * channel's funder is that account. Pure.
 */
export function pickGuard(openMetaXdr: string | undefined, channel: string, funder: string | undefined, fallback?: GuardChoice): GuardChoice | undefined {
  const approved = openMetaXdr
    ? metaEvents(openMetaXdr).find((e) => e.topics[0] === "channel_approved" && (e.data as Record<string, unknown>)?.channel === channel)
    : undefined;
  if (approved) return { address: approved.contract, account: String(approved.topics[1]), ruleId: Number(approved.topics[2]), from: "the open's channel_approved event" };
  return fallback && funder !== undefined && fallback.account === funder ? fallback : undefined;
}

/** Reads everything `verifyClose` checks from Horizon and Soroban RPC. Read-only. */
export async function fetchEvidence(closeHash: string, o: FetchOptions): Promise<RawEvidence> {
  const server = o.server ?? new rpc.Server(o.rpcUrl);
  const close = await fetchTx(closeHash, o);
  const ev: RawEvidence = { network: o.passphrase, close };
  const call = contractCall(close.envelopeXdr);
  if (!call || !(call.fn === "close" || call.fn === "settle")) return ev;
  const channel = call.contract;
  ev.channelEntryXdr = await readEntry(server, dataKey(channel, xdr.ScVal.scvLedgerKeyContractInstance()));
  if (o.open) ev.open = { ...(await fetchTx(o.open.hash, o)), hashFrom: o.open.from };

  const funder = ev.channelEntryXdr ? (entryValue(ev.channelEntryXdr).storage?.From as string | undefined) : undefined;
  const g = pickGuard(ev.open?.resultMetaXdr, channel, funder, o.guardFallback);
  if (g) {
    ev.guard = {
      address: g.address,
      addressFrom: g.from,
      ruleId: g.ruleId,
      channelInfoXdr: await readEntry(
        server,
        dataKey(g.address, xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Channel"), new Address(g.account).toScVal(), new Address(channel).toScVal()])),
      ),
      paramsXdr: await readEntry(server, dataKey(g.address, xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Params"), new Address(g.account).toScVal(), xdr.ScVal.scvU32(g.ruleId)]))),
      instanceXdr: await readEntry(server, dataKey(g.address, xdr.ScVal.scvLedgerKeyContractInstance())),
    };
  }

  // The channel's own prepare_commitment(amount), simulated from a throwaway source that need not exist.
  const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), "0"), { fee: "100", networkPassphrase: o.passphrase })
    .addOperation(new Contract(channel).call("prepare_commitment", nativeToScVal(call.args[0] as bigint, { type: "i128" })))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx).catch(() => undefined);
  if (sim && rpc.Api.isSimulationSuccess(sim) && sim.result) {
    ev.contractCommitmentHex = Buffer.from(scValToNative(sim.result.retval) as Uint8Array).toString("hex");
  }
  return ev;
}

/** One voucher of the demo's server-sent events (POST /api/ask): cumulative amount, tokens it adds, sign time. */
export interface LoggedVoucher {
  n: number;
  answer: number;
  /** Cumulative amount on the channel, in token base units. */
  amount: string;
  tokens: number;
  signMs: number;
  price: string;
  /** Text the provider streamed since the previous voucher (what this voucher pays for). */
  text: string;
}

export interface VoucherLog {
  answers: { answer: number; text: string; tokens: number; vouchers: number; paid: string; model: string; reportedOutputTokens?: number; finish?: string }[];
  info: string[];
  vouchers: LoggedVoucher[];
}

/** Parses saved server-sent-event streams of the demo's /api/ask, one per answer, in order. */
export function parseAskStreams(streams: string[]): VoucherLog {
  const log: VoucherLog = { answers: [], info: [], vouchers: [] };
  streams.forEach((s, i) => {
    let pending = "";
    for (const block of s.split(/\n\n+/)) {
      const ev = block.match(/^event: (\w+)\ndata: (.*)$/s);
      if (!ev) continue;
      const data = JSON.parse(ev[2]!) as unknown;
      if (ev[1] === "text") pending += String(data);
      else if (ev[1] === "info") log.info.push(String(data));
      else if (ev[1] === "voucher") {
        const v = data as { amount: string; tokens: number; ms: number; price: string };
        log.vouchers.push({ n: log.vouchers.length + 1, answer: i + 1, amount: v.amount, tokens: v.tokens, signMs: v.ms, price: v.price, text: pending });
        pending = "";
      } else if (ev[1] === "done") {
        const d = data as VoucherLog["answers"][number];
        log.answers.push({ ...d, answer: i + 1 });
      } else if (ev[1] === "error") throw new Error(`stream ${i + 1} ended with an error: ${String(data)}`);
    }
  });
  return log;
}

/** The published voucher log (docs/evidence/v6-run/vouchers.json), as far as the close check needs it. */
export interface PublishedLog {
  closeTx: string;
  vouchers: { amount: string; tokens: number }[];
}

/**
 * Adds one check to `report` when `log` belongs to its close: the log's last cumulative amount is the
 * amount the close cashed. Returns whether the log belongs to this close.
 */
export function checkVoucherLog(report: Report, log: PublishedLog, path = "docs/evidence/v6-run/vouchers.json"): boolean {
  if (log.closeTx !== report.facts.closeHash) return false;
  const last = log.vouchers.at(-1);
  const tokens = log.vouchers.reduce((s, v) => s + v.tokens, 0);
  report.checks.push({
    ok: last !== undefined && last.amount === String(report.facts.amount),
    what: `the published voucher log's last cumulative amount (${last?.amount}, voucher ${log.vouchers.length} of ${log.vouchers.length}, ${tokens} tokens) is the amount the close cashed`,
  });
  report.lines.push(`voucher log ${path}: ${log.vouchers.length} vouchers, ${tokens} tokens, last amount ${last?.amount}`);
  return true;
}
