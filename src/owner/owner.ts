/**
 * The owner's controls over channel-guard, with the owner's key only.
 *
 * Every write is a call to channel-guard signed by the owner through the smart account's
 * owner rule (rule 0), so the owner key never needs Pepe's agent key, its voucher key or a
 * provider key. A separate fee payer (a plain Stellar account) sends the transaction:
 * FEE_PAYER_SECRET if set, otherwise the owner's own ed25519 key used as a G account.
 *
 * Amounts are USDC base units (7 decimals) as bigint. Every write checks what it can
 * before it signs (the daily limit is never below `max_payment`, at most 20 providers or
 * merchants, and so on), so most mistakes are explained before anything reaches the chain.
 */
import { Address, Keypair, StrKey, nativeToScVal, type rpc, xdr } from "@stellar/stellar-sdk";
import { basename } from "node:path";
import { type ChannelReader, readChannel } from "../lib/channel.ts";
import { loadDeployment, loadSecrets, need, secretsFile, type Deployment, type Role } from "../lib/config.ts";
import { approvedChannels } from "../lib/events.ts";
import { Soroban, type SmartAccountAuth, type TxResult } from "../lib/soroban.ts";
import { freeze, isFrozen, unfreeze } from "./freeze.ts";

/** USDC on Stellar has 7 decimals. */
export const USDC_DECIMALS = 7;
const UNIT = 10n ** BigInt(USDC_DECIMALS);
/** channel-guard's MAX_PROVIDERS and MAX_MERCHANTS (contracts/channel-guard/src/guard.rs). */
export const MAX_PROVIDERS = 20;
export const MAX_MERCHANTS = 20;
/** About 5 s a ledger on testnet; used only to show TTLs in days. */
const SECONDS_PER_LEDGER = 5;

/** The calls the owner commands make. A `Soroban` has them; tests pass a fake. */
export interface OwnerChain {
  read: Soroban["read"];
  invoke: Soroban["invoke"];
  server: Pick<rpc.Server, "getLedgerEntries" | "getLatestLedger">;
}

export interface OwnerActors {
  dep: Deployment;
  sb: OwnerChain;
  /** The human acting through the owner rule. */
  owner: SmartAccountAuth;
  /** The G account that pays the fees. Never a signer on the smart account. */
  feePayer: string;
  /** Whether `sb` only simulates. */
  dryRun: boolean;
}

export interface LoadOwnerOptions {
  dryRun?: boolean;
  /** Reads the secrets of the given roles. Tests pass a fake to see which roles are asked for. */
  secrets?: (...roles: Role[]) => Record<string, string>;
}

/**
 * The owner's actors from `.env.<network>.owner` (OWNER_SECRET_HEX, and FEE_PAYER_SECRET if
 * set) or the same names in the environment. Never reads the agent's, the vouchers' or the
 * provider's file.
 */
export function loadOwner(o: LoadOwnerOptions = {}): OwnerActors & { sb: Soroban } {
  const dep = loadDeployment();
  const s = (o.secrets ?? loadSecrets)("owner");
  const secretHex = need(s, "OWNER_SECRET_HEX");
  if (!/^[0-9a-f]{64}$/i.test(secretHex)) throw new Error("OWNER_SECRET_HEX must be 32 bytes in hex");
  const ownerKey = Keypair.fromRawEd25519Seed(Buffer.from(secretHex, "hex"));
  const publicHex = Buffer.from(ownerKey.rawPublicKey()).toString("hex");
  if (publicHex !== dep.ownerPublicKey) {
    throw new Error(`OWNER_SECRET_HEX is not the owner of this deployment: its public key is ${publicHex}, deployments/${dep.network}.json has ${dep.ownerPublicKey}`);
  }
  const feeKey = s.FEE_PAYER_SECRET ? Keypair.fromSecret(s.FEE_PAYER_SECRET) : ownerKey;
  const dryRun = Boolean(o.dryRun);
  return {
    dep,
    sb: new Soroban(dep, feeKey, dryRun, { simulateUnfunded: dryRun }),
    owner: { account: dep.pepeAccount, ruleId: dep.ownerRuleId, signer: { secretHex, publicHex, verifier: dep.ed25519Verifier } },
    feePayer: feeKey.publicKey(),
    dryRun,
  };
}

// ---------- amounts and addresses ----------

/** "2.5" -> 25000000n. Refuses negatives, exponents and more than 7 decimals. */
export function parseUsdc(text: string): bigint {
  const m = text.trim().match(/^(\d+)(?:\.(\d{1,7}))?$/);
  if (!m) throw new Error(`"${text}" is not an amount of USDC: write a number with at most ${USDC_DECIMALS} decimals, such as 2.5`);
  return BigInt(m[1]!) * UNIT + BigInt((m[2] ?? "").padEnd(USDC_DECIMALS, "0"));
}

/** 25000000n -> "2.5 USDC". */
export function formatUsdc(units: bigint): string {
  const sign = units < 0n ? "-" : "";
  const abs = units < 0n ? -units : units;
  const frac = (abs % UNIT).toString().padStart(USDC_DECIMALS, "0").replace(/0+$/, "");
  return `${sign}${abs / UNIT}${frac ? `.${frac}` : ""} USDC`;
}

/** A G (account) or C (contract) address, checked. */
export function parseAddress(text: string, what = "address"): string {
  const a = text.trim();
  if (!StrKey.isValidEd25519PublicKey(a) && !StrKey.isValidContract(a)) throw new Error(`"${text}" is not a valid Stellar ${what} (G... or C...)`);
  return a;
}

/**
 * A comma-separated list of addresses, each checked, in the order given. Duplicates are kept,
 * so the command that uses the list can refuse them. An empty string or "none" is the empty list.
 */
export function parseAddressList(text: string, what = "address"): string[] {
  if (text.trim() === "" || text.trim() === "none") return [];
  return text.split(",").map((t) => parseAddress(t, what));
}

// ---------- reads ----------

/** channel-guard's GuardParams, as scValToNative gives them. */
export interface GuardParams {
  factory: string;
  token: string;
  providers: string[];
  commitment_key: Uint8Array;
  daily_limit: bigint;
  max_refund_wait: number;
  merchants: string[];
  max_payment: bigint;
}

const ruleArg = (o: Pick<OwnerActors, "dep">) => xdr.ScVal.scvU32(o.dep.agentRuleId);
const accountArg = (o: Pick<OwnerActors, "dep">) => new Address(o.dep.pepeAccount).toScVal();

export async function readParams(o: Pick<OwnerActors, "dep" | "sb">): Promise<GuardParams> {
  const p = (await o.sb.read(o.dep.channelGuard, "params", ruleArg(o), accountArg(o))) as GuardParams;
  return { ...p, providers: p.providers.map(String), merchants: (p.merchants ?? []).map(String) };
}

export interface ProviderStatus {
  address: string;
  /** The provider's own daily cap, or undefined if it has none. */
  limit?: bigint;
  spentToday: bigint;
}

export interface TtlStatus {
  what: string;
  /** Last ledger the entry lives to, or undefined if it does not exist. */
  liveUntil?: number;
}

export interface GuardStatus {
  ledger: number;
  params: GuardParams;
  spentToday: bigint;
  frozen: boolean;
  providers: ProviderStatus[];
  ttl: TtlStatus[];
  feePayer: { address: string; funded: boolean };
}

/** One persistent entry of channel-guard, keyed as `Key::<name>(...)` in guard.rs. */
function guardEntry(guard: string, name: string, ...args: xdr.ScVal[]): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(guard).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), ...args]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

function instanceKey(contract: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contract).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

/** Everything the owner may want to see, read-only. Sends nothing. */
export async function readStatus(o: Pick<OwnerActors, "dep" | "sb" | "feePayer">): Promise<GuardStatus> {
  const rule = ruleArg(o);
  const account = accountArg(o);
  const guard = o.dep.channelGuard;
  const [params, spentToday, frozen, latest] = await Promise.all([
    readParams(o),
    o.sb.read(guard, "spent_today", rule, account) as Promise<bigint>,
    o.sb.read(guard, "frozen", rule, account) as Promise<boolean>,
    o.sb.server.getLatestLedger(),
  ]);
  const providers = await Promise.all(
    params.providers.map(async (address) => {
      const who = [rule, account, new Address(address).toScVal()];
      const [limit, spent] = await Promise.all([o.sb.read(guard, "provider_limit", ...who), o.sb.read(guard, "provider_spent_today", ...who)]);
      return { address, limit: limit == null ? undefined : (limit as bigint), spentToday: spent as bigint };
    }),
  );

  const named: [string, xdr.LedgerKey][] = [
    ["channel-guard instance", instanceKey(guard)],
    ["the rule's params", guardEntry(guard, "Params", account, rule)],
    ["the rule's day counter", guardEntry(guard, "Spend", account, rule)],
    ["the freeze flag", guardEntry(guard, "Frozen", account, rule)],
  ];
  const [found, funded] = await Promise.all([Promise.all(named.map(([, k]) => o.sb.server.getLedgerEntries(k))), feePayerFunded(o)]);
  const ttl: TtlStatus[] = named.map(([what], i) => ({ what, liveUntil: found[i]!.entries[0]?.liveUntilLedgerSeq }));
  // The guard's wasm, from its instance.
  const v = found[0]!.entries[0]?.val;
  if (v?.type === "contractData" && v.contractData.val.type === "scvContractInstance") {
    const exe = v.contractData.val.instance.executable;
    if (exe.type === "contractExecutableWasm") {
      const res = await o.sb.server.getLedgerEntries(xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: exe.wasmHash })));
      ttl.splice(1, 0, { what: `channel-guard wasm ${exe.wasmHash.toString().slice(0, 8)}…`, liveUntil: res.entries[0]?.liveUntilLedgerSeq });
    }
  }
  return { ledger: latest.sequence, params, spentToday, frozen, providers, ttl, feePayer: { address: o.feePayer, funded } };
}

/** What reading Pepe's money needs: also the channels' own storage and channel-guard's events. */
export interface MoneyReader {
  dep: Deployment;
  sb: ChannelReader & { server: Pick<rpc.Server, "getHealth" | "getEvents"> };
}

/** USDC in Pepe's own account: not what is locked in channels. */
export async function readBalance(o: MoneyReader): Promise<bigint> {
  return (await o.sb.read(o.dep.usdc, "balance", accountArg(o))) as bigint;
}

export interface OwnerChannel {
  channel: string;
  provider: string;
  /** What is still inside. Up to all of it may already be owed to the provider in vouchers. */
  balance: bigint;
  /** Set once a close has started: from this ledger on, Pepe can take the rest back. */
  refundFrom?: number;
}

export interface ChannelsStatus {
  /** The first ledger the RPC still has events for. Channels approved before it are not in the list. */
  since: number;
  withMoney: OwnerChannel[];
  /** Channels with nothing inside, and approvals whose channel was never opened. */
  empty: number;
  /** Channels that do not run this deployment's channel code: what they say about themselves is not shown. */
  unknownCode: string[];
  /** Channels the RPC did not answer for: they may hold money. */
  unread: string[];
}

/** Channels read at once, so the public RPC does not refuse them. */
const READS_AT_ONCE = 4;

/** Where Pepe's money is locked: every channel in channel-guard's recent events, read on-chain. Sends nothing. */
export async function readChannels(o: MoneyReader): Promise<ChannelsStatus> {
  const { since, channels } = await approvedChannels(o.sb.server, o.dep.channelGuard, o.dep.pepeAccount);
  const out: ChannelsStatus = { since, withMoney: [], empty: 0, unknownCode: [], unread: [] };
  const look = async (id: string) => {
    try {
      const st = await readChannel(o.sb, id);
      if (st.wasmHash !== o.dep.channelWasmHash) out.unknownCode.push(id);
      else if (st.balance > 0n) out.withMoney.push({ channel: id, provider: st.to, balance: st.balance, refundFrom: st.closeEffectiveAt });
      else out.empty++;
    } catch (e) {
      // Only "no such contract" means the channel was never opened. Any other error says nothing about its money.
      if ((e as { code?: unknown }).code === 404) out.empty++;
      else out.unread.push(id);
    }
  };
  for (let i = 0; i < channels.length; i += READS_AT_ONCE) await Promise.all(channels.slice(i, i + READS_AT_ONCE).map(look));
  // Answers come in any order: list them as they were approved.
  out.withMoney.sort((a, b) => channels.indexOf(a.channel) - channels.indexOf(b.channel));
  return out;
}

/** The `balance` and `channels` lines of `pnpm run owner status`. A part that cannot be read says so, and the rest stays. */
export async function moneyLines(o: MoneyReader, ledger: number): Promise<string[]> {
  const why = (e: unknown) => ((e as Error).message ?? String(e)).split("\n")[0];
  const [balance, channels] = await Promise.allSettled([readBalance(o), readChannels(o)]);
  const lines = [`balance:       ${balance.status === "fulfilled" ? `${formatUsdc(balance.value)} in Pepe's account` : `not read (${why(balance.reason)})`}`];
  if (channels.status === "rejected") return [...lines, `channels:      not read (${why(channels.reason)})`];
  const { since, withMoney, empty, unknownCode, unread } = channels.value;
  const inside = withMoney.reduce((n, c) => n + c.balance, 0n);
  lines.push(`channels:      ${withMoney.length} with money, ${formatUsdc(inside)} inside`);
  for (const c of withMoney) {
    const state = c.refundFrom === undefined ? "open" : `closing, refund from ledger ${c.refundFrom}`;
    lines.push(`  ${c.channel}  ${formatUsdc(c.balance)} inside, provider ${c.provider}, ${state}`);
  }
  for (const id of unread) lines.push(`  ${id}  not read: it may hold money, try again`);
  for (const id of unknownCode) lines.push(`  ${id}  does not run this deployment's channel code: not counted`);
  lines.push(`  ${empty} more hold nothing or were never opened. Events go back to ledger ${since} (about ${ttlDays(ledger, since).toFixed(1)} days): older channels are not listed`);
  return lines;
}

/** Whether the fee payer exists on the network (it must, to send anything). */
export async function feePayerFunded(o: Pick<OwnerActors, "sb" | "feePayer">): Promise<boolean> {
  const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(o.feePayer).xdrAccountId() }));
  return (await o.sb.server.getLedgerEntries(key)).entries.length > 0;
}

/** How to fund the fee payer, or name another one: printed when it has no account on the network. */
export function fundHint(o: Pick<OwnerActors, "dep" | "feePayer">): string {
  const friendbot = o.dep.network === "testnet" ? `  curl "https://friendbot.stellar.org/?addr=${o.feePayer}"\n` : "";
  return (
    `The fee payer ${o.feePayer} has no account on ${o.dep.network}, so nothing can be sent. Fund it once${friendbot ? ":" : "."}\n` +
    friendbot +
    `or set FEE_PAYER_SECRET (in ${basename(secretsFile("owner"))} or the environment) to the secret (S...) of a funded account.`
  );
}

/**
 * For commands that send: undefined if the fee payer exists, otherwise `fundHint`. Call it
 * before the first chain call, so an unfunded fee payer gets this hint and not "Account not found".
 */
export async function feePayerProblem(o: Pick<OwnerActors, "dep" | "sb" | "feePayer" | "dryRun">): Promise<string | undefined> {
  if (o.dryRun) return undefined;
  return (await feePayerFunded(o)) ? undefined : fundHint(o);
}

/** Days from `ledger` to `liveUntil`, at about 5 s a ledger. */
export const ttlDays = (liveUntil: number, ledger: number) => ((liveUntil - ledger) * SECONDS_PER_LEDGER) / 86_400;

// ---------- writes ----------

/** What a write did: `tx` is undefined when nothing needed to change. In a dry run `tx.hash` is "". */
export interface Outcome {
  what: string;
  tx?: TxResult;
  /** Something the owner should know, such as what the call leaves untouched. */
  note?: string;
  /** True when no one but the fee payer signed (keep_alive). Otherwise the owner rule signed. */
  permissionless?: boolean;
}

function invokeAsOwner(o: OwnerActors, method: string, args: xdr.ScVal[]): Promise<TxResult> {
  return o.sb.invoke(o.dep.channelGuard, method, [...args, ruleArg(o), accountArg(o)], o.owner);
}

const addressVec = (list: string[]) => xdr.ScVal.scvVec(list.map((a) => new Address(a).toScVal()));
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });

export async function setFrozen(o: OwnerActors, on: boolean): Promise<Outcome> {
  if (o.dryRun) {
    // freeze()/unfreeze() skip the call when nothing would change; a dry run still shows it.
    if ((await isFrozen(o)) === on) return { what: on ? "Pepe is already frozen" : "Pepe is not frozen" };
    const tx = await invokeAsOwner(o, "set_frozen", [xdr.ScVal.scvBool(on)]);
    return { what: on ? "freeze Pepe" : "unfreeze Pepe", tx };
  }
  const tx = on ? await freeze(o) : await unfreeze(o);
  if (!tx) return { what: on ? "Pepe is already frozen" : "Pepe is not frozen" };
  return {
    what: on ? "froze Pepe" : "unfroze Pepe",
    tx,
    note: on ? "Money already in an open channel stays spendable until the channel closes: run `pnpm reclaim` on Pepe's machine." : undefined,
  };
}

export async function approveProvider(o: OwnerActors, provider: string): Promise<Outcome> {
  parseAddress(provider, "provider");
  const p = await readParams(o);
  if (p.providers.includes(provider)) return { what: `already approved: ${p.providers.join(", ")}` };
  if (p.providers.length >= MAX_PROVIDERS) throw new Error(`channel-guard takes at most ${MAX_PROVIDERS} providers; remove one first`);
  const next = [...p.providers, provider];
  const tx = await invokeAsOwner(o, "set_providers", [addressVec(next)]);
  return { what: `approve ${provider} (${next.length} provider(s))`, tx };
}

export async function removeProvider(o: OwnerActors, provider: string): Promise<Outcome> {
  parseAddress(provider, "provider");
  const p = await readParams(o);
  if (!p.providers.includes(provider)) throw new Error(`${provider} is not an approved provider (approved: ${p.providers.join(", ") || "none"})`);
  const next = p.providers.filter((x) => x !== provider);
  const tx = await invokeAsOwner(o, "set_providers", [addressVec(next)]);
  return {
    what: `remove ${provider} (${next.length} provider(s) left)`,
    tx,
    note: "Open channels to it can still be closed and refunded, but take no new money. Its own daily cap, if any, stays stored.",
  };
}

export async function setDailyLimit(o: OwnerActors, limit: bigint): Promise<Outcome> {
  if (limit <= 0n) throw new Error("the daily limit must be more than 0 (to stop all spending, use `pnpm run owner freeze`)");
  const p = await readParams(o);
  if (p.max_payment > limit) {
    throw new Error(
      `max_payment is ${formatUsdc(p.max_payment)}, more than ${formatUsdc(limit)}; channel-guard would refuse it (#4111 InvalidParams). Lower it first: pnpm run owner merchants ${p.merchants.join(",") || "none"} ${formatUsdc(limit).replace(" USDC", "")}`,
    );
  }
  if (p.daily_limit === limit) return { what: `the daily limit is already ${formatUsdc(limit)}` };
  const tx = await invokeAsOwner(o, "set_daily_limit", [i128(limit)]);
  return { what: `set the daily limit from ${formatUsdc(p.daily_limit)} to ${formatUsdc(limit)}`, tx };
}

export async function setProviderLimit(o: OwnerActors, provider: string, limit: bigint): Promise<Outcome> {
  parseAddress(provider, "provider");
  if (limit < 0n) throw new Error("a provider's limit cannot be negative (0 removes it)");
  const p = await readParams(o);
  if (limit > p.daily_limit) throw new Error(`${formatUsdc(limit)} is over the daily limit of ${formatUsdc(p.daily_limit)}; a provider's cap only has effect inside it`);
  const tx = await invokeAsOwner(o, "set_provider_limit", [new Address(provider).toScVal(), i128(limit)]);
  return {
    what: limit === 0n ? `remove ${provider}'s own daily cap` : `cap ${provider} at ${formatUsdc(limit)} a day`,
    tx,
    note: p.providers.includes(provider) ? undefined : "This provider is not approved: the cap applies once it is.",
  };
}

export async function setMerchants(o: OwnerActors, merchants: string[], maxPayment: bigint): Promise<Outcome> {
  for (const m of merchants) parseAddress(m, "merchant");
  if (new Set(merchants).size !== merchants.length) throw new Error("a merchant is listed twice");
  if (merchants.length > MAX_MERCHANTS) throw new Error(`channel-guard takes at most ${MAX_MERCHANTS} merchants`);
  if (maxPayment < 0n) throw new Error("max_payment cannot be negative (0 turns direct payments off)");
  const p = await readParams(o);
  if (maxPayment > p.daily_limit) throw new Error(`max_payment ${formatUsdc(maxPayment)} is over the daily limit of ${formatUsdc(p.daily_limit)}; channel-guard would refuse it (#4111 InvalidParams)`);
  const tx = await invokeAsOwner(o, "set_merchants", [addressVec(merchants), i128(maxPayment)]);
  return {
    what: `set ${merchants.length} merchant(s), max_payment ${formatUsdc(maxPayment)}`,
    tx,
    note: maxPayment === 0n ? "max_payment 0 turns direct payments off." : merchants.length === 0 ? "No merchants: no direct payment can pass." : undefined,
  };
}

export async function setTerms(o: OwnerActors, factory: string, token: string, maxRefundWait: number): Promise<Outcome> {
  parseAddress(factory, "factory");
  parseAddress(token, "token");
  if (!StrKey.isValidContract(factory) || !StrKey.isValidContract(token)) throw new Error("the factory and the token are contracts (C...)");
  if (factory === token) throw new Error("the factory and the token must differ");
  if (!Number.isInteger(maxRefundWait) || maxRefundWait <= 0 || maxRefundWait > 0xffffffff) throw new Error("max_refund_wait must be a whole number of ledgers, more than 0");
  const p = await readParams(o);
  const tx = await invokeAsOwner(o, "set_terms", [new Address(factory).toScVal(), new Address(token).toScVal(), xdr.ScVal.scvU32(maxRefundWait)]);
  return {
    what: `set terms: factory ${factory}, token ${token}, max_refund_wait ${maxRefundWait} ledgers`,
    tx,
    note: p.token !== token ? "The token changed: limits are in the token's base units, so review them." : undefined,
  };
}

/** Permissionless: renews the rule's params, freeze flag and day counter. No signature from anyone but the fee payer. */
export async function keepAlive(o: OwnerActors): Promise<Outcome> {
  const tx = await o.sb.invoke(o.dep.channelGuard, "keep_alive", [accountArg(o), ruleArg(o)]);
  return { what: "renew the rule's params, freeze flag and day counter (keep_alive)", tx, permissionless: true };
}
