/**
 * Cost sheet: what each on-chain step of Leash Orbit Mou costs on testnet.
 *
 *   pnpm costs                 # tables
 *   pnpm costs --json          # the same numbers as JSON
 *   pnpm costs --setup-payer   # once: create the G-to-G comparison payer (see below)
 *
 * Two kinds of numbers, always labelled:
 * - SIMULATED: today's cost of each step for the current deployment (deployments/testnet.json),
 *   from Soroban RPC `simulateTransaction` with real signatures. Nothing is submitted: no fee is
 *   paid, no state changes. The agent's key, the voucher key and the comparison payer sign auth
 *   entries and a voucher for the simulation only. The RPC receives them, so the auth entries expire
 *   AUTH_VALID_LEDGERS (2) ledgers after signing, about 10 seconds.
 * - RECORDED: transactions this repository already sent and links to (web/proof.json,
 *   interop/x402/result-testnet.json, interop/sak/result-testnet.json, docs/MPP-INTEROP.md) and
 *   every channel the current guard approved within RPC retention. `fee_charged` comes from
 *   Horizon; the split into non-refundable, refundable and rent comes from RPC `getTransaction`
 *   while the transaction is inside RPC retention (about 7 days on testnet).
 *
 * Needs .env.testnet and .env.testnet.vouchers (the deploy writes them). It never reads the owner's
 * or the provider's key. The G-to-G row needs a comparison payer: a fresh testnet G account with a
 * little USDC that belongs to no role of the product, kept in $LEASH_DATA_DIR/costs-payer.json.
 * `--setup-payer` creates it (friendbot, then one transaction that adds the USDC trustline and swaps
 * 5 testnet XLM for USDC on the testnet DEX). That is the only mode that submits anything, and only
 * from that fresh account. Without the file, the G-to-G row says it was not simulated.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  Account,
  Address,
  Asset,
  Contract,
  Horizon,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  authorizeEntry,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { loadAgent, type AgentActors } from "../src/lib/actors.ts";
import { readChannel, type ChannelState } from "../src/lib/channel.ts";
import { ROOT, dataDir } from "../src/lib/config.ts";
import { contractErrors, entryAddress, smartAccountSigner, type SmartAccountAuth } from "../src/lib/soroban.ts";
import {
  AUTH_VALID_LEDGERS,
  STEP_LABEL,
  STEP_PAYER,
  accountLabel,
  breakEven,
  classify,
  describeCall,
  entryChanges,
  feeSplit,
  hashesInJson,
  hashesInMarkdown,
  isPriced,
  pickChannels,
  recordedBreakEven,
  scanFinished,
  table,
  voucherAmount,
  xlm,
  type Call,
  type FeeSplit,
  type Step,
} from "./costs-lib.ts";

const HORIZON = "https://horizon-testnet.stellar.org";
/** Minimum inclusion fee of one operation, in stroops. */
const BASE_FEE = 100n;
/** Amounts the simulations use, in USDC base units (7 decimals). */
const OPEN_AMOUNT = 500_000n; // 0.05 USDC
const TOP_UP_AMOUNT = 100_000n; // 0.01 USDC
const PAYMENT_AMOUNT = 100_000n; // 0.01 USDC, the same as the recorded x402 payments
const VOUCHER_STEP = 10_000n; // the simulated close cashes 0.001 USDC more than is already withdrawn
const REFUND_WAIT = 12;

/** JSON form of a stellar-sdk 17 XDR object, bigints as strings. */
const toJson = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

// ---------- simulation ----------

interface Simulated {
  step: Step;
  ok: boolean;
  /** Resource fee the simulation asks for (minResourceFee), stroops. */
  resourceFee?: bigint;
  /** Inclusion fee assumed: 100 stroops per transaction, 200 when a facilitator wraps it in a fee bump. */
  inclusionFee: bigint;
  note: string;
}

interface SimOptions {
  /** Transaction source: the account that would pay the fee. */
  source: string;
  /** The smart account and rule that sign, for calls the guard checks. */
  auth?: SmartAccountAuth;
  /** G accounts that sign their own auth entry. */
  signers?: Keypair[];
}

/** Simulates once to learn the auth entries, signs them, simulates again with the signatures and returns the resource fee. */
async function simulate(server: rpc.Server, passphrase: string, contract: string, method: string, args: xdr.ScVal[], o: SimOptions): Promise<bigint> {
  const build = (op: xdr.Operation) =>
    new TransactionBuilder(new Account(o.source, "0"), { fee: BASE_FEE.toString(), networkPassphrase: passphrase }).addOperation(op).setTimeout(120).build();
  const first = await server.simulateTransaction(build(new Contract(contract).call(method, ...args)));
  if (rpc.Api.isSimulationError(first)) throw simError(first);
  const { sequence } = await server.getLatestLedger();
  const signed = await Promise.all(
    (first.result?.auth ?? []).map(async (entry) => {
      const who = entryAddress(entry);
      if (!who) return entry;
      if (o.auth && who === o.auth.account) return authorizeEntry(entry, smartAccountSigner(entry, o.auth), sequence + AUTH_VALID_LEDGERS, passphrase);
      const kp = o.signers?.find((k) => k.publicKey() === who);
      if (kp) return authorizeEntry(entry, kp, sequence + AUTH_VALID_LEDGERS, passphrase);
      throw new Error(`no signer for the auth entry of ${who}`);
    }),
  );
  const second = await server.simulateTransaction(build(Operation.invokeContractFunction({ contract, function: method, args, auth: signed })));
  if (rpc.Api.isSimulationError(second)) throw simError(second);
  return BigInt(second.minResourceFee);
}

function simError(sim: rpc.Api.SimulateTransactionErrorResponse): Error {
  const codes = contractErrors(sim.events).map((e) => `#${e.code}`);
  const first = sim.error.split("\n")[0] ?? sim.error;
  const names: Record<string, string> = { "#2": "#2 NotClosed", "#3": "#3 RefundWaitingPeriodNotElapsed" };
  return new Error(codes.length ? `refused with ${codes.map((c) => names[c] ?? c).join(", ")}` : first.slice(0, 160));
}

/** Channels the current guard approved for this account within RPC retention, from its `channel_approved` events. */
async function approvedChannels(server: rpc.Server, guard: string, account: string): Promise<{ channel: string; txHash: string }[]> {
  const latest = await server.getLatestLedger();
  const health = await server.getHealth();
  const out: { channel: string; txHash: string }[] = [];
  const filters = [{ type: "contract" as const, contractIds: [guard], topics: [[xdr.ScVal.scvSymbol("channel_approved").toXDR("base64"), "*", "*"]] }];
  let page = await server.getEvents({ startLedger: Math.max(health.oldestLedger + 1, latest.sequence - 120_000), filters, limit: 200 });
  for (;;) {
    for (const e of page.events) {
      const who = scValToNative(e.topic[1]!) as string;
      const value = scValToNative(e.value) as { channel?: string };
      if (who === account && value.channel && !out.some((c) => c.channel === value.channel)) out.push({ channel: value.channel, txHash: e.txHash });
    }
    if (scanFinished(page, 200)) break;
    page = await server.getEvents({ cursor: page.cursor, filters, limit: 200 });
  }
  return out;
}

/** States of channels listed oldest first, read a few at a time. Channels that cannot be read are left out. */
async function readChannels(a: AgentActors, channels: { channel: string }[]): Promise<ChannelState[]> {
  const out: (ChannelState | undefined)[] = [];
  for (let i = 0; i < channels.length; i += 6) {
    out.push(...(await Promise.all(channels.slice(i, i + 6).map((c) => readChannel(a.sb, c.channel).catch(() => undefined)))));
  }
  return out.filter((s): s is ChannelState => !!s);
}

// ---------- comparison payer ----------

const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const payerFile = () => join(dataDir(), "costs-payer.json");

/** The comparison payer for the G-to-G row, if `--setup-payer` created it. */
function loadPayer(): Keypair | undefined {
  if (!existsSync(payerFile())) return undefined;
  return Keypair.fromSecret((JSON.parse(readFileSync(payerFile(), "utf8")) as { secret: string }).secret);
}

/**
 * Creates the comparison payer: a fresh testnet account that belongs to no role of the product.
 * Friendbot funds it, then one transaction adds the USDC trustline and swaps 5 testnet XLM for at
 * least 0.05 testnet USDC. Prints the hashes. Sends nothing for Pepe, the owner or the provider.
 */
async function setupPayer(): Promise<void> {
  const horizon = new Horizon.Server(HORIZON);
  const usdc = new Asset("USDC", USDC_ISSUER);
  let kp = loadPayer();
  if (!kp) {
    kp = Keypair.random();
    mkdirSync(dataDir(), { recursive: true });
    writeFileSync(`${payerFile()}.tmp`, JSON.stringify({ publicKey: kp.publicKey(), secret: kp.secret() }, null, 2), { mode: 0o600 });
    renameSync(`${payerFile()}.tmp`, payerFile());
  }
  console.log(`Comparison payer ${kp.publicKey()} (secret in ${payerFile()}, never printed).`);
  if ((await fetch(`${HORIZON}/accounts/${kp.publicKey()}`)).status !== 200) {
    const res = await fetch(`https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
    const body = (await res.json()) as { hash?: string; detail?: string };
    if (!res.ok) throw new Error(`friendbot failed: ${body.detail ?? res.status}`);
    console.log(`friendbot: ${body.hash}`);
  }
  const acc = await horizon.loadAccount(kp.publicKey());
  const held = acc.balances.find((b) => "asset_code" in b && b.asset_code === "USDC" && b.asset_issuer === USDC_ISSUER);
  if (held && Number(held.balance) >= 0.05) {
    console.log(`Already holds ${held.balance} USDC; nothing sent.`);
    return;
  }
  const b = new TransactionBuilder(acc, { fee: "1000", networkPassphrase: Networks.TESTNET }).setTimeout(120);
  if (!held) b.addOperation(Operation.changeTrust({ asset: usdc }));
  b.addOperation(Operation.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: "5", destination: kp.publicKey(), destAsset: usdc, destMin: "0.05", path: [] }));
  const tx = b.build();
  tx.sign(kp);
  const res = await horizon.submitTransaction(tx);
  console.log(`trustline and swap: ${res.hash} (successful ${res.successful})`);
}

async function simulateAll(a: AgentActors, channels: { channel: string }[]): Promise<{ rows: Simulated[]; channel?: ChannelState; refundChannel?: ChannelState }> {
  const { dep, sb } = a;
  const server = sb.server;
  const pass = sb.passphrase;
  const submitter = sb.submitter.publicKey();
  const rows: Simulated[] = [];
  const run = async (step: Step, note: string, inclusionFee: bigint, f: () => Promise<bigint>) => {
    try {
      rows.push({ step, ok: true, resourceFee: await f(), inclusionFee, note });
    } catch (e) {
      rows.push({ step, ok: false, inclusionFee, note: `not simulated: ${(e as Error).message}` });
    }
  };
  const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
  const addr = (s: string) => new Address(s).toScVal();
  const providers = [dep.provider, dep.provider2].filter(Boolean) as string[];

  // The newest channel of Pepe's that is open and funded, and the newest one whose close_start wait is over.
  const { sequence } = await server.getLatestLedger();
  const { open, refundable } = pickChannels(await readChannels(a, channels), {
    from: dep.pepeAccount,
    commitmentKey: dep.commitmentPublicKey,
    providers,
    ledger: sequence,
  });

  await run("open", `${xlm(OPEN_AMOUNT).replace(/0+$/, "")} USDC to ${short(dep.provider)}, refund wait ${REFUND_WAIT}, a fresh salt`, BASE_FEE, () =>
    simulate(
      server,
      pass,
      dep.factory,
      "open",
      [
        xdr.ScVal.scvBytes(Buffer.alloc(32, 7)),
        addr(dep.usdc),
        addr(dep.pepeAccount),
        xdr.ScVal.scvBytes(Buffer.from(dep.commitmentPublicKey, "hex")),
        addr(dep.provider),
        i128(OPEN_AMOUNT),
        xdr.ScVal.scvU32(REFUND_WAIT),
      ],
      { source: submitter, auth: a.agent },
    ),
  );

  const none = (what: string) => async (): Promise<bigint> => {
    throw new Error(`Pepe has no ${what} v6 channel within RPC retention`);
  };
  const on = open ? `on ${short(open.channel)}` : "";
  await run("top_up", `${xlm(TOP_UP_AMOUNT).replace(/0+$/, "")} USDC ${on}`, BASE_FEE, () =>
    open ? simulate(server, pass, open.channel, "top_up", [i128(TOP_UP_AMOUNT)], { source: submitter, auth: a.agent }) : none("open")(),
  );
  await run("provider_close", `cashes ${open ? xlm(voucherAmount(open.withdrawn, open.deposited, VOUCHER_STEP)) : "?"} USDC, the rest goes back ${on}`, BASE_FEE, () => {
    if (!open) return none("open")();
    const v = a.commitment.sign(open.channel, voucherAmount(open.withdrawn, open.deposited, VOUCHER_STEP), pass);
    return simulate(server, pass, open.channel, "close", [i128(v.amount), xdr.ScVal.scvBytes(Buffer.from(v.sig, "hex"))], { source: open.to });
  });
  await run("close_start", on, BASE_FEE, () => (open ? simulate(server, pass, open.channel, "close_start", [], { source: submitter, auth: a.agent }) : none("open")()));
  // refund works only once a close_start's wait is over, and one simulation cannot build on another,
  // so it needs a channel that is already past its wait and still holds money.
  await run("refund", refundable ? `${xlm(refundable.balance)} USDC back from ${short(refundable.channel)}, past its close_start wait` : "", BASE_FEE, () =>
    refundable ? simulate(server, pass, refundable.channel, "refund", [], { source: submitter, auth: a.agent }) : none("closing, past-the-wait, funded")(),
  );

  const merchant = (dep as { merchants?: string[] }).merchants?.[0];
  await run("merchant_payment", `0.01 USDC to ${merchant ? short(merchant) : "?"}; fee-bumped by the facilitator`, 2n * BASE_FEE, () => {
    if (!merchant) throw new Error("the deployment approves no merchant");
    return simulate(server, pass, dep.usdc, "transfer", [addr(dep.pepeAccount), addr(merchant), i128(PAYMENT_AMOUNT)], { source: submitter, auth: a.agent });
  });

  const payer = loadPayer();
  await run("g_to_g_transfer", `0.01 USDC, comparison payer ${payer ? short(payer.publicKey()) : "?"} to ${merchant ? short(merchant) : "?"}, signed auth entry; fee-bumped`, 2n * BASE_FEE, () => {
    if (!payer) throw new Error("no comparison payer; run pnpm costs --setup-payer once");
    if (!merchant) throw new Error("the deployment approves no merchant");
    return simulate(server, pass, dep.usdc, "transfer", [addr(payer.publicKey()), addr(merchant), i128(PAYMENT_AMOUNT)], { source: submitter, signers: [payer] });
  });
  return { rows, channel: open, refundChannel: refundable };
}

// ---------- recorded ----------

interface Recorded {
  hash: string;
  step: Step;
  /** Which deployment's account signed, e.g. "v6", "v4", "public v6", "SAK wallet". */
  account: string;
  createdAt: string;
  ledger: number;
  successful: boolean;
  feeCharged: bigint;
  split?: FeeSplit;
  /** Ledger entries created, and existing entries whose TTL was extended (rent paid ahead). */
  entries?: { created: number; renewed: number };
  /** The other part of fee_charged: inclusion fee (and, for a fee bump, the outer fee). */
  inclusion?: bigint;
  source: string;
  /** The contract the transaction called: for a close, the channel. */
  contract: string;
  call: Call;
}

/** Labels for every smart account this repository deployed, from deployments/*.json and the SAK run. */
function accountLabels(): Map<string, string> {
  const out = new Map<string, string>();
  const dir = join(ROOT, "deployments");
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    const label = accountLabel(f);
    const d = JSON.parse(readFileSync(join(dir, f), "utf8")) as { pepeAccount?: string };
    if (d.pepeAccount && label) out.set(d.pepeAccount, label);
  }
  const sak = join(ROOT, "interop", "sak", "result-testnet.json");
  if (existsSync(sak)) {
    const w = (JSON.parse(readFileSync(sak, "utf8")) as { wallet?: unknown }).wallet;
    const id = typeof w === "string" ? w : (w as { address?: string; contractId?: string } | undefined)?.contractId ?? (w as { address?: string } | undefined)?.address;
    if (id) out.set(id, "SAK wallet, v5 guard");
  }
  return out;
}

/** Hashes from the files this repository publishes, each with the file it came from. */
function recordedSources(): Map<string, string> {
  const out = new Map<string, string>();
  const add = (hashes: string[], source: string) => {
    for (const h of hashes) if (!out.has(h)) out.set(h, source);
  };
  const json = (p: string) => JSON.parse(readFileSync(join(ROOT, p), "utf8")) as unknown;
  for (const p of ["web/proof.json", "interop/x402/result-testnet.json", "interop/sak/result-testnet.json"]) if (existsSync(join(ROOT, p))) add(hashesInJson(json(p)), p);
  const mpp = join(ROOT, "docs", "MPP-INTEROP.md");
  if (existsSync(mpp)) add(hashesInMarkdown(readFileSync(mpp, "utf8")), "docs/MPP-INTEROP.md");
  return out;
}

async function rpcMeta(rpcUrl: string, hash: string): Promise<{ split?: FeeSplit; entries?: { created: number; renewed: number } }> {
  const res = (await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: { hash } }),
  }).then((r) => r.json())) as { result?: { status?: string; resultMetaXdr?: string } };
  if (res.result?.status !== "SUCCESS" || !res.result.resultMetaXdr) return {};
  const meta = toJson(xdr.TransactionMeta.fromXDR(res.result.resultMetaXdr, "base64"));
  return { split: feeSplit(meta), entries: entryChanges(meta) };
}

async function loadRecorded(rpcUrl: string, sources: Map<string, string>, labels: Map<string, string>): Promise<{ rows: Recorded[]; skipped: number; missing: string[] }> {
  const rows: Recorded[] = [];
  const missing: string[] = [];
  let skipped = 0;
  const entries = [...sources.entries()];
  // A few at a time, to be gentle with the public Horizon and RPC.
  for (let i = 0; i < entries.length; i += 6) {
    await Promise.all(
      entries.slice(i, i + 6).map(async ([hash, source]) => {
        const res = await fetch(`${HORIZON}/transactions/${hash}`);
        if (!res.ok) {
          missing.push(hash);
          return;
        }
        const h = (await res.json()) as { successful: boolean; created_at: string; ledger: number; fee_charged: string; envelope_xdr: string };
        const call = describeCall(toJson(xdr.TransactionEnvelope.fromXDR(h.envelope_xdr, "base64")));
        const step = call && classify(call);
        const signer = call?.signers.find((s) => labels.has(s));
        const account = signer ? labels.get(signer)! : step === "provider_close" || step === "provider_settle" ? "provider" : call?.signers[0]?.startsWith("G") ? "G account" : "-";
        if (!call || !isPriced(step, account)) {
          skipped++;
          return;
        }
        const { split, entries } = await rpcMeta(rpcUrl, hash).catch(() => ({ split: undefined, entries: undefined }));
        const feeCharged = BigInt(h.fee_charged);
        rows.push({
          hash,
          step,
          account,
          createdAt: h.created_at,
          ledger: h.ledger,
          successful: h.successful,
          feeCharged,
          split,
          entries,
          inclusion: split ? feeCharged - split.nonRefundable - split.refundable : undefined,
          source,
          contract: call.contract,
          call,
        });
      }),
    );
  }
  rows.sort((x, y) => x.ledger - y.ledger);
  return { rows, skipped, missing };
}

// ---------- report ----------

const short = (s: string) => `${s.slice(0, 8)}…`;
const fmt = (n: bigint | undefined) => (n === undefined ? "n/a" : n.toLocaleString("en-US"));
const STEPS = Object.keys(STEP_LABEL) as Step[];

async function main() {
  if (process.argv.includes("--setup-payer")) return setupPayer();
  const asJson = process.argv.includes("--json");
  const a = loadAgent();
  const { dep } = a;
  if (dep.network !== "testnet") throw new Error("pnpm costs reads Horizon testnet; LEASH_NETWORK must be testnet");
  const server = a.sb.server;
  const latest = await server.getLatestLedger();
  const fees = await server.getFeeStats();
  const now = new Date().toISOString();

  const channels = await approvedChannels(server, dep.channelGuard, dep.pepeAccount);
  const sources = recordedSources();
  for (const c of channels) if (!sources.has(c.txHash)) sources.set(c.txHash, "channel_approved event of the current guard");

  const [sim, rec] = await Promise.all([simulateAll(a, channels), loadRecorded(dep.rpcUrl, sources, accountLabels())]);
  const simTotal = (s: Step) => {
    const r = sim.rows.find((x) => x.step === s && x.ok);
    return r?.resourceFee === undefined ? undefined : r.resourceFee + r.inclusionFee;
  };

  // Break-even, simulated today: one channel (open + provider close) against one payment per request.
  const channelNow = simTotal("open") !== undefined && simTotal("provider_close") !== undefined ? simTotal("open")! + simTotal("provider_close")! : undefined;
  const breakEvenNow = (["g_to_g_transfer", "merchant_payment"] as Step[]).map((s) => {
    const per = simTotal(s);
    return { per: s, perPayment: per, channel: channelNow, n: per && channelNow ? breakEven(channelNow, per) : undefined };
  });

  // Break-even, recorded: each recorded open, plus a close (see recordedBreakEven for which one),
  // against the latest recorded G-to-G x402 payment.
  const ok = rec.rows.filter((r) => r.successful);
  const recorded = recordedBreakEven(
    rec.rows.map((r) => ({ ...r, rent: r.split?.rent })),
    { currentChannels: new Set(channels.map((c) => c.channel)), simulatedClose: simTotal("provider_close") },
  );
  const g2g = recorded.payment;
  const close = recorded.close;
  const breakEvenRecorded = recorded.opens;

  if (asJson) {
    const big = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
    console.log(
      JSON.stringify(
        big({
          generatedAt: now,
          ledger: latest.sequence,
          deployment: { channelGuard: dep.channelGuard, pepeAccount: dep.pepeAccount },
          inclusionFeeStats: fees.sorobanInclusionFee,
          simulated: { channel: sim.channel?.channel, refundChannel: sim.refundChannel?.channel, rows: sim.rows },
          recorded: rec.rows.map(({ call: _c, ...r }) => r),
          skippedRecorded: rec.skipped,
          missingOnHorizon: rec.missing,
          breakEven: { simulated: breakEvenNow, recorded: breakEvenRecorded, recordedClose: close, recordedPayment: g2g?.hash },
        }),
        null,
        2,
      ),
    );
    return;
  }

  const p = (s = "") => console.log(s);
  p(`Leash Orbit Mou cost sheet, Stellar testnet`);
  p(`Run at ${now}, ledger ${latest.sequence}. 1 XLM = 10,000,000 stroops.`);
  p(`Deployment: channel-guard ${dep.channelGuard}, Pepe's account ${dep.pepeAccount}.`);
  const sif = fees.sorobanInclusionFee;
  p(`Soroban inclusion fee on the network now (stroops): min ${sif.min}, p50 ${sif.p50}, p90 ${sif.p90}, max ${sif.max}. The tables assume 100 per transaction, 200 with a fee bump.`);
  p();
  p(`SIMULATED NOW (simulateTransaction with real signatures that expire ${AUTH_VALID_LEDGERS} ledgers later; nothing submitted, no fee paid)`);
  p(`Simulated channel: ${sim.channel ? sim.channel.channel : "none open"}. Refund channel: ${sim.refundChannel ? sim.refundChannel.channel : "none past its wait"}.`);
  p(
    table(
      ["step", "paid by", "resource fee", "inclusion", "total stroops", "total XLM", "note"],
      sim.rows.map((r) => [
        STEP_LABEL[r.step],
        STEP_PAYER[r.step],
        fmt(r.resourceFee),
        fmt(r.inclusionFee),
        r.ok ? fmt(r.resourceFee! + r.inclusionFee) : "n/a",
        r.ok ? xlm(r.resourceFee! + r.inclusionFee) : "n/a",
        r.note,
      ]),
    ),
  );
  p(`A simulation gives the total resource fee, rent included, but not the rent on its own; the recorded rows below have the split.`);
  p();
  p(`RECORDED ON TESTNET (Horizon fee_charged; split from RPC getTransaction inside its ~7-day retention, else n/a)`);
  p(
    table(
      ["date (UTC)", "step", "account", "tx", "ok", "fee_charged", "XLM", "non-refundable", "refundable", "of which rent", "inclusion", "created/renewed", "from"],
      rec.rows.map((r) => [
        r.createdAt.replace("T", " ").replace("Z", ""),
        r.step,
        r.account,
        r.hash,
        String(r.successful),
        fmt(r.feeCharged),
        xlm(r.feeCharged),
        fmt(r.split?.nonRefundable),
        fmt(r.split?.refundable),
        fmt(r.split?.rent),
        fmt(r.inclusion),
        r.entries ? `${r.entries.created}/${r.entries.renewed}` : "n/a",
        r.source,
      ]),
    ),
  );
  p(`created/renewed: ledger entries the transaction created, and existing entries whose time to live it extended (rent paid ahead).`);
  p(`${rec.rows.length} priced transactions; ${rec.skipped} other linked transactions (deploys, owner setters, trustlines, friendbot) are not priced.`);
  if (rec.missing.length) p(`Not found on Horizon: ${rec.missing.join(", ")}`);
  p();
  p(`RECORDED, PER STEP (successful only)`);
  p(
    table(
      ["step", "count", "min stroops", "max stroops", "min XLM", "max XLM", "rent min", "rent max"],
      STEPS.flatMap((s) => {
        const r = ok.filter((x) => x.step === s);
        if (!r.length) return [];
        const f = r.map((x) => x.feeCharged);
        const rent = r.flatMap((x) => (x.split ? [x.split.rent] : []));
        // Math.min and Math.max do not take bigints.
        const sorted = (v: bigint[]) => [...v].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
        const min = (v: bigint[]) => sorted(v)[0]!;
        const max = (v: bigint[]) => sorted(v).at(-1)!;
        return [[s, String(r.length), fmt(min(f)), fmt(max(f)), xlm(min(f)), xlm(max(f)), rent.length ? fmt(min(rent)) : "n/a", rent.length ? fmt(max(rent)) : "n/a"]];
      }),
    ),
  );
  p();
  p(`BREAK-EVEN: paid requests after which one channel (open + close by provider) costs less in fees than one on-chain payment per request`);
  p(`Vouchers inside a channel are signed off chain and cost no fee. Each top_up adds its own fee to the channel's side.`);
  p(
    table(
      ["basis", "channel fees", "per-request payment", "per-request fees", "break-even requests"],
      [
        ...breakEvenNow.map((b) => [
          "simulated now",
          b.channel === undefined ? "n/a" : `${fmt(b.channel)} (${xlm(b.channel)} XLM)`,
          STEP_LABEL[b.per],
          b.perPayment === undefined ? "n/a" : fmt(b.perPayment),
          b.n === undefined ? "n/a" : String(b.n),
        ]),
        // Simulations ask for the refundable part up front, so they price a payment above what the network charged.
        [
          "simulated channel, recorded payment",
          channelNow === undefined ? "n/a" : `${fmt(channelNow)} (${xlm(channelNow)} XLM)`,
          g2g ? `x402 exact ${short(g2g.hash)} ${g2g.createdAt.slice(0, 10)}` : "n/a",
          fmt(g2g?.feeCharged),
          channelNow !== undefined && g2g ? String(breakEven(channelNow, g2g.feeCharged)) : "n/a",
        ],
        ...breakEvenRecorded.map((b) => [
          `recorded, open ${b.date.slice(0, 10)} (${b.account}, rent ${fmt(b.rent)})`,
          b.closeFee === undefined ? "n/a" : `${fmt(b.openFee + b.closeFee)} (${xlm(b.openFee + b.closeFee)} XLM)`,
          g2g ? `x402 exact ${short(g2g.hash)} ${g2g.createdAt.slice(0, 10)}` : "n/a",
          fmt(b.perPayment),
          b.n === undefined ? "n/a" : String(b.n),
        ]),
      ],
    ),
  );
  if (close) p(`Recorded rows add one close by provider: the ${close.basis}${close.hash ? ` ${close.hash}` : ""}, ${fmt(close.fee)} stroops.`);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
