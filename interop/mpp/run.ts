/**
 * Pepe's guarded channel, served and closed by the official Stellar MPP SDK.
 *
 *   1. Pepe opens a 0.05 USDC channel to Provider A from its smart account. channel-guard checks
 *      it on-chain, and the voucher key is the one the owner pinned (src/lib/channel.ts openChannel).
 *   2. The SDK's channel server (@stellar/mpp, unmodified, from GitHub at a pinned commit) serves a
 *      paid route for that channel on 127.0.0.1, set up like the SDK's examples/channel-server.ts.
 *   3. The SDK's channel client pays three answers with vouchers signed by Pepe's pinned key.
 *   4. Provider A closes the channel with the SDK's close and the latest voucher: Provider A gets
 *      what the vouchers say, and the contract sends the rest back to Pepe's smart account.
 *
 * Testnet only. Two transactions: the open (fee paid by Pepe's submitter) and the close (fee paid
 * by Provider A). Everything in between is off-chain.
 *
 * One machine plays both sides, like the demo. Pepe's side loads only Pepe's files (loadAgent:
 * .env.testnet and .env.testnet.vouchers). Provider A's key (.env.testnet.provider) is used only to
 * close. No key is printed. Pepe's channel is saved in LEASH_DATA_DIR (default interop/mpp/data,
 * never the demo's data/), so if the run stops half-way, `pnpm reclaim` from the repo root with the
 * same LEASH_DATA_DIR gets the money back.
 */
import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Account, Address, Contract, Keypair, Networks, StrKey, TransactionBuilder, rpc, scValToNative } from "@stellar/stellar-sdk";
import { Receipt } from "mppx";
import { Mppx as MppxServer, Request as NodeRequest, Store } from "mppx/server";
import { Mppx as MppxClient } from "mppx/client";
import { ALL_ZEROS, CloseSendLimitError, UnrecoverableCloseError } from "@stellar/mpp";
import * as ChannelServer from "@stellar/mpp/channel/server";
import * as ChannelClient from "@stellar/mpp/channel/client";
import { loadAgent, type AgentActors } from "../../src/lib/actors.ts";
import { openChannel, readChannel, verifyVoucher } from "../../src/lib/channel.ts";
import { dataDir, loadSecrets, need, type Deployment } from "../../src/lib/config.ts";
import { writeJson } from "../../src/lib/json-file.ts";
import { MockLlm, pickLlm, type Llm } from "../../src/lib/llm.ts";
import { LIST_PRICE } from "../../src/lib/protocol.ts";
import { SorobanError } from "../../src/lib/soroban.ts";
import { ChannelBook, type SavedChannel } from "../../src/agent/book.ts";
import { Pepe } from "../../src/agent/pepe.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
// Never the demo's data/: Pepe keeps one channel per provider there, and this run must not replace it.
process.env.LEASH_DATA_DIR = resolve(process.env.LEASH_DATA_DIR || join(HERE, "data"));

const NETWORK = "stellar:testnet" as const;
/** 0.05 USDC, in base units (7 decimals). */
const DEPOSIT = 500_000n;
/** Ledgers Provider A has to cash after Pepe starts a close alone. Pepe always uses 12. */
const REFUND_WAIT = 12;
/** The MPP channel intent charges per request, up front: an answer of at most 32 tokens at Pepe's list price. */
const MAX_TOKENS = 32;
const PRICE = BigInt(MAX_TOKENS) * LIST_PRICE;
const QUESTIONS = [
  "What is a one-way payment channel?",
  "Why does Pepe sign vouchers off-chain?",
  "Who can close the channel, and who gets the rest?",
];

const sdkSpec = (JSON.parse(readFileSync(join(HERE, "package.json"), "utf8")) as { dependencies: Record<string, string> }).dependencies;
const txLink = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
/** Display only; amounts stay bigint everywhere else. */
const usdc = (units: bigint) => `${(Number(units) / 1e7).toFixed(4)} USDC`;
/** mppx takes the request price as a decimal string in token units. */
const decimal = (units: bigint) => `${units / 10_000_000n}.${(units % 10_000_000n).toString().padStart(7, "0")}`.replace(/\.?0+$/, "");
const say = (s = "") => console.log(s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The SDK's operator messages that matter (warnings and errors); debug and info stay quiet. */
const sdkLogger = {
  debug() {},
  info() {},
  warn: (msg: string) => say(`   [sdk] ${msg}`),
  error: (msg: string) => say(`   [sdk] ${msg}`),
};

/** Pepe's own channel book, so `pnpm reclaim` finds this run's channel. It never holds the voucher secret. */
const book = () => new ChannelBook(join(dataDir(), "pepe-channels.json"));
/** The record of a channel this run opened or adopted, saved in the book. */
function saveOpen(s: Setup, channel: string, openTx?: string): SavedChannel {
  const c: SavedChannel = { channel, provider: s.dep.provider, commitmentPublicHex: s.a.commitment.publicHex, signed: "0", status: "open", openTx, createdAt: Date.now() };
  book().put(c);
  return c;
}
/** A channel of an earlier run, other than `except`, that still holds money. */
async function unfinished(s: Setup, except?: string): Promise<{ channel: string; balance: bigint } | undefined> {
  for (const c of book().all()) {
    if (c.provider !== s.dep.provider || c.status === "closed" || c.channel === except) continue;
    const { balance } = await readChannel(s.a.sb, c.channel);
    if (balance > 0n) return { channel: c.channel, balance };
  }
  return undefined;
}

/** Everything the run needs, checked before anything is sent. */
interface Setup {
  a: AgentActors;
  dep: Deployment;
  /** Provider A's secret, only for the close. */
  providerSecret: string;
  /** Pepe's pinned voucher key, as a Keypair of this package's stellar-sdk (the one the SDK uses). */
  voucherKey: Keypair;
  chain: rpc.Server;
  llm: Llm;
}

async function setup(): Promise<Setup> {
  const a = loadAgent();
  const { dep } = a;
  if (dep.network !== "testnet" || dep.networkPassphrase !== Networks.TESTNET) throw new Error("this run is for testnet only");
  const providerSecret = need(loadSecrets("provider"), "PROVIDER_SECRET");
  if (Keypair.fromSecret(providerSecret).publicKey() !== dep.provider) throw new Error(".env.testnet.provider is not Provider A of deployments/testnet.json");
  const voucherKey = Keypair.fromRawEd25519Seed(Buffer.from(a.commitment.secretHex, "hex"));
  if (Buffer.from(voucherKey.rawPublicKey()).toString("hex") !== dep.commitmentPublicKey) {
    throw new Error("the voucher key in .env.testnet.vouchers is not the one channel-guard pins (#4115)");
  }
  // A real model only when asked for: the run never probes local ports for one.
  const llm = process.env.LLM_BASE_URL ? await pickLlm() : new MockLlm();
  return { a, dep, providerSecret, voucherKey, chain: new rpc.Server(dep.rpcUrl), llm };
}

/** USDC balance of an account or contract, read by simulation with this package's own stellar-sdk. */
async function usdcBalance(s: Setup, who: string): Promise<bigint> {
  const call = new TransactionBuilder(new Account(ALL_ZEROS, "0"), { fee: "100", networkPassphrase: s.dep.networkPassphrase })
    .addOperation(new Contract(s.dep.usdc).call("balance", new Address(who).toScVal()))
    .setTimeout(30)
    .build();
  const sim = await s.chain.simulateTransaction(call);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error(`cannot read the USDC balance of ${who}`);
  return BigInt(scValToNative(sim.result.retval) as bigint);
}

/** An earlier run that stopped half-way must be reclaimed before a new channel replaces its record. */
async function refuseUnfinished(s: Setup): Promise<void> {
  const earlier = await unfinished(s);
  if (earlier) {
    throw new Error(
      `an earlier run left ${usdc(earlier.balance)} in channel ${earlier.channel}. Get it back first, from the repo root:\n` +
        `  LEASH_DATA_DIR=${dataDir()} pnpm reclaim`,
    );
  }
}

/** Step 1: Pepe's agent key opens the channel; channel-guard checks the authorization on-chain. */
async function openGuarded(s: Setup): Promise<SavedChannel> {
  say(`1. Pepe opens a ${usdc(DEPOSIT)} channel to Provider A; channel-guard checks it on-chain`);
  let opened: Awaited<ReturnType<typeof openChannel>>;
  try {
    opened = await openChannel(s.a.sb, s.a.agent, {
      provider: s.dep.provider,
      amount: DEPOSIT,
      refundWaitingPeriod: REFUND_WAIT,
      commitment: s.a.commitment,
    });
  } catch (e) {
    // The channel address is only known once the open is confirmed, so no record exists yet. If the
    // send went through and only the confirmation failed (an RPC error while polling), a channel
    // may hold the deposit: say where to look and how to get it back.
    const sent = e instanceof SorobanError ? e.txHash : undefined;
    say(`   the open did not confirm (${(e as Error).message.split("\n")[0]}).`);
    say(`   If it landed anyway, a new channel holds ${usdc(DEPOSIT)}. Look for a factory \`open\` in`);
    say(`   ${sent ? txLink(sent) : `https://stellar.expert/explorer/testnet/account/${s.a.sb.submitter.publicKey()}`}`);
    say(`   and take the channel address from its \`open\` event, then get the money back with:`);
    say(`   MPP_RECOVER_CHANNEL=<channel address> LEASH_DATA_DIR=${dataDir()} pnpm start`);
    throw e;
  }
  const { channel, tx } = opened;
  const saved = saveOpen(s, channel, tx.hash);
  say(`   channel   ${channel}`);
  say(`   open tx   ${tx.hash}`);
  say(`             ${txLink(tx.hash)}`);
  return saved;
}

/** The SDK pins no channel code, so Pepe's side checks what it opened, as our provider does. */
async function checkOpened(s: Setup, channel: string): Promise<void> {
  const st = await readChannel(s.a.sb, channel);
  const facts: [boolean, string][] = [
    [st.wasmHash === s.dep.channelWasmHash, `runs the known channel code (${s.dep.channelWasmHash.slice(0, 8)}…)`],
    [st.from === s.dep.pepeAccount, "is funded by Pepe's smart account"],
    [st.to === s.dep.provider && st.token === s.dep.usdc, "pays Provider A in USDC"],
    [st.commitmentKey === s.dep.commitmentPublicKey, "takes vouchers from the key the owner pinned"],
    [st.deposited === DEPOSIT && st.refundWaitingPeriod === REFUND_WAIT, `holds ${usdc(DEPOSIT)}, refund wait ${REFUND_WAIT} ledgers`],
  ];
  for (const [ok, what] of facts) say(`   ${ok ? "ok  " : "FAIL"}      ${what}`);
  if (facts.some(([ok]) => !ok)) throw new Error("the channel on-chain is not the one Pepe asked for");
  say();
}

/**
 * Step 2: the SDK's channel server, set up like its examples/channel-server.ts (the channel, the
 * pinned key as a G... strkey, an in-memory store, stellar:testnet), plus the recipient and currency
 * checks the SDK recommends. One paid route: GET /answer?q=...
 */
async function serve(s: Setup, channel: string, store: Store.AtomicStore, http: Server, credentials: string[]): Promise<string> {
  const mpp = MppxServer.create({
    secretKey: randomBytes(32).toString("hex"),
    methods: [
      ChannelServer.stellar.channel({
        channel,
        commitmentKey: StrKey.encodeEd25519PublicKey(Buffer.from(s.dep.commitmentPublicKey, "hex")),
        store,
        network: NETWORK,
        recipient: s.dep.provider,
        currency: s.dep.usdc,
        logger: sdkLogger,
      }),
    ],
  });
  // `channel` is also the method's default; the published types want it named.
  const charge = mpp.channel({ channel, amount: decimal(PRICE), description: `One answer of at most ${MAX_TOKENS} tokens from Provider A` });
  http.on(
    "request",
    NodeRequest.toNodeListener(async (req) => {
      const url = new URL(req.url);
      if (req.method !== "GET" || url.pathname !== "/answer") return Response.json({ error: "not found" }, { status: 404 });
      const paid = await charge(req);
      if (paid.status === 402) return paid.challenge;
      // Paid: the SDK verified the voucher against the channel's on-chain key and state.
      credentials.push(req.headers.get("authorization") ?? "");
      let text = "";
      await s.llm.stream((url.searchParams.get("q") ?? "").slice(0, 200), MAX_TOKENS, async (c) => { text += c.text; }, AbortSignal.timeout(60_000));
      return paid.withReceipt(Response.json({ answer: text, model: s.llm.name }));
    }),
  );
  const port = await listen(http);
  const base = `http://127.0.0.1:${port}`;
  say(`2. The SDK's channel server serves ${base}/answer for this channel, ${usdc(PRICE)} per answer`);
  say();
  return base;
}

/** Listens on 127.0.0.1 only, on MPP_PORT or the first free port between 9100 and 9199. */
async function listen(server: Server): Promise<number> {
  const ports = process.env.MPP_PORT ? [Number(process.env.MPP_PORT)] : Array.from({ length: 100 }, (_, i) => 9100 + i);
  for (const port of ports) {
    const ok = await new Promise<boolean>((done) => {
      const failed = () => done(false);
      server.once("error", failed);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", failed);
        done(true);
      });
    });
    if (ok) return port;
  }
  throw new Error(`no free port in ${process.env.MPP_PORT ?? "9100-9199"}`);
}

/** Step 3: the SDK's channel client pays with Pepe's pinned voucher key, for this channel only. */
async function pay(s: Setup, saved: SavedChannel, base: string): Promise<Receipt.Receipt[]> {
  say(`3. The SDK's channel client pays ${QUESTIONS.length} answers with vouchers signed by Pepe's pinned key`);
  const client = MppxClient.create({
    polyfill: false,
    methods: [
      ChannelClient.stellar.channel({
        commitmentKey: s.voucherKey,
        allowedChannels: [saved.channel],
        network: NETWORK,
        store: Store.memory(),
        // The SDK's client signs whatever price the server's challenge asks (on top of what it already
        // signed). Pepe's side refuses any other price, before the key signs: throwing here aborts the
        // payment. channel-guard's deposit and daily limit are the only other bounds on this path.
        onProgress(ev) {
          if (ev.type === "challenge") {
            if (BigInt(ev.amount) !== PRICE) throw new Error(`the server asked ${ev.amount} base units for one answer; the agreed price is ${PRICE}`);
            if (BigInt(ev.cumulativeAmount) > DEPOSIT) throw new Error(`a voucher for ${ev.cumulativeAmount} would exceed the ${DEPOSIT} deposit`);
            say(`   402 challenge for ${ev.amount} base units; Pepe's key signs a voucher for ${ev.cumulativeAmount} in total`);
          }
          // Like Pepe: what it signed is on disk before the voucher leaves.
          if (ev.type === "signed") book().raiseSigned(saved.channel, BigInt(ev.cumulativeAmount));
        },
      }),
    ],
  });
  const receipts: Receipt.Receipt[] = [];
  for (const [i, q] of QUESTIONS.entries()) {
    const t0 = performance.now();
    const res = await client.fetch(`${base}/answer?q=${encodeURIComponent(q)}`);
    const raw = await res.text();
    const header = res.headers.get("payment-receipt");
    if (res.status !== 200 || !header) throw new Error(`answer ${i + 1}: HTTP ${res.status} ${raw.slice(0, 300)}`);
    const receipt = Receipt.deserialize(header);
    receipts.push(receipt);
    const answer = String((JSON.parse(raw) as { answer?: unknown }).answer ?? "");
    say(`   #${i + 1} paid: HTTP 200 in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    say(`      receipt ${JSON.stringify(receipt)}`);
    say(`      answer  ${JSON.stringify(answer.slice(0, 100))}…`);
  }
  say();
  return receipts;
}

interface Latest {
  amount: bigint;
  /** Hex. */
  signature: string;
}

/** Step 4, before the close: the latest voucher the SDK's server accepted is a voucher in our format too. */
async function latestVoucher(s: Setup, channel: string, store: Store.AtomicStore): Promise<Latest> {
  const latest = await ChannelServer.getLatestCommitment({ store, channel });
  if (!latest) throw new Error("the SDK's server holds no voucher to close with");
  const signature = Buffer.from(latest.signature).toString("hex");
  say(`4. Provider A closes the channel with the SDK's closeWithLatestCommitment (latest voucher: ${latest.amount} base units)`);
  // ed25519 is deterministic: the same key over the same bytes gives the same signature.
  const sameBytes =
    verifyVoucher({ channel, amount: latest.amount, sig: signature }, s.dep.commitmentPublicKey, s.dep.networkPassphrase) &&
    s.a.commitment.sign(channel, latest.amount, s.dep.networkPassphrase).sig === signature;
  say(`   ${sameBytes ? "ok  " : "FAIL"}      our verifyVoucher accepts the SDK client's voucher, and our CommitmentSigner signs it identically`);
  if (!sameBytes) throw new Error("the SDK's voucher bytes differ from ours");
  return { amount: latest.amount, signature };
}

/** Step 4, after the close: the channel paid exactly the latest voucher and holds nothing. */
async function checkClosed(s: Setup, channel: string, latest: Latest, before: { pepe: bigint; provider: bigint }): Promise<bigint> {
  const end = await readChannel(s.a.sb, channel);
  const [pepe, provider] = await Promise.all([usdcBalance(s, s.dep.pepeAccount), usdcBalance(s, s.dep.provider)]);
  say(`   channel   Provider A withdrew ${usdc(end.withdrawn)}; ${usdc(end.balance)} left in the channel`);
  say(`   balances  Provider A +${usdc(provider - before.provider)}, Pepe's account +${usdc(pepe - before.pepe)}`);
  say(`             (balance changes include anything else these accounts did meanwhile)`);
  if (end.withdrawn !== latest.amount || end.balance !== 0n) throw new Error("the channel did not settle as the latest voucher says");
  say();
  return end.withdrawn;
}

/**
 * The SDK's close with the latest stored voucher. It reads the chain before it sends, so it is
 * safe to call again after a send that did not get through.
 */
async function closeWithSdk(s: Setup, store: Store.AtomicStore, channel: string): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      const hash = await ChannelServer.closeWithLatestCommitment({
        store,
        channel,
        feePayer: { envelopeSigner: s.providerSecret },
        network: NETWORK,
        rpcUrl: s.dep.rpcUrl,
        pollTimeoutMs: 90_000,
        pollMaxAttempts: 60,
        logger: sdkLogger,
      });
      if (hash) return hash;
      const st = await ChannelServer.getChannelState({ channel, network: NETWORK, rpcUrl: s.dep.rpcUrl });
      throw new UnrecoverableCloseError(
        st.balance === 0n
          ? `the channel is already closed and empty (an earlier close landed): https://stellar.expert/explorer/testnet/contract/${channel}`
          : "the SDK sent no close: it holds no voucher for this channel",
      );
    } catch (e) {
      // A close that was sent but not confirmed in time names its hash: wait for it before sending again.
      const sent = /[0-9a-f]{64}/.exec((e as Error).message)?.[0];
      for (let i = 0; sent && i < 40; i++) {
        const got = await s.chain.getTransaction(sent);
        if (got.status === rpc.Api.GetTransactionStatus.SUCCESS) return sent;
        if (got.status === rpc.Api.GetTransactionStatus.FAILED) break;
        await sleep(3_000);
      }
      if (e instanceof UnrecoverableCloseError || e instanceof CloseSendLimitError || attempt >= 3) throw e;
      say(`   close attempt ${attempt} failed (${(e as Error).message.split("\n")[0]}); trying again`);
      await sleep(6_000);
    }
  }
}

/** Something failed after the open: close with the latest voucher, or else Pepe takes everything back. */
async function recover(s: Setup, store: Store.AtomicStore, channel: string): Promise<void> {
  say("\nThe run failed after the open. Getting the channel's money out:");
  try {
    if (await ChannelServer.getLatestCommitment({ store, channel })) {
      say(`   closed with the latest voucher: ${txLink(await closeWithSdk(s, store, channel))}`);
      return;
    }
    // No voucher was accepted, so nothing is owed: Pepe closes alone and takes the deposit back.
    const r = await new Pepe(s.a).reclaim((line) => say(`   ${line}`), s.dep.provider);
    say(`   ${usdc(r.refunded)} back to Pepe (close_start ${r.closeTx ?? "-"}, refund ${r.refundTx ?? "-"})`);
  } catch (e) {
    say(`   that failed too (${(e as Error).message.split("\n")[0]}). From the repo root, run:`);
    say(`   LEASH_DATA_DIR=${dataDir()} pnpm reclaim`);
  }
}

/**
 * `MPP_RECOVER_CHANNEL=C… pnpm start`: for an open that landed but never confirmed here, so no
 * record was saved. Checks the channel is Pepe's to Provider A with the pinned key, saves the record
 * `pnpm reclaim` reads, and has Pepe close it and take the deposit back. No voucher was signed for
 * such a channel, so nothing is owed to Provider A.
 */
async function adoptAndReclaim(s: Setup, channel: string): Promise<void> {
  say(`Recovering channel ${channel}`);
  const st = await readChannel(s.a.sb, channel);
  const mine =
    st.wasmHash === s.dep.channelWasmHash && st.from === s.dep.pepeAccount && st.to === s.dep.provider && st.commitmentKey === s.dep.commitmentPublicKey;
  if (!mine) throw new Error("that channel is not Pepe's channel to Provider A with the pinned voucher key");
  if (st.balance === 0n) {
    say("   it is already empty: nothing to recover");
    return;
  }
  const earlier = await unfinished(s, channel);
  if (earlier) {
    throw new Error(`the data dir already tracks ${earlier.channel}, which still holds money: reclaim it first`);
  }
  saveOpen(s, channel);
  const r = await new Pepe(s.a).reclaim((line) => say(`   ${line}`), s.dep.provider);
  say(`   ${usdc(r.refunded)} back to Pepe (close_start ${r.closeTx ?? "-"}, refund ${r.refundTx ?? "-"})`);
}

async function main(): Promise<void> {
  const s = await setup();
  const adopt = process.env.MPP_RECOVER_CHANNEL;
  if (adopt) {
    if (!StrKey.isValidContract(adopt)) throw new Error("MPP_RECOVER_CHANNEL must be a contract address (C…)");
    return adoptAndReclaim(s, adopt);
  }
  say("Leash Orbit Mou with the official Stellar MPP SDK, on testnet");
  say(`   SDK       @stellar/mpp ${sdkSpec["@stellar/mpp"]} (main, unreleased), mppx ${sdkSpec.mppx}`);
  say(`   Pepe      ${s.dep.pepeAccount} (smart account; agent rule ${s.dep.agentRuleId} guarded by channel-guard ${s.dep.channelGuard})`);
  say(`   Provider  ${s.dep.provider} (Provider A)`);
  say(`   Answers   ${s.llm.name}`);
  say(`   Data dir  ${dataDir()}`);
  say();
  await refuseUnfinished(s);

  const saved = await openGuarded(s);
  let closeTx: string | undefined;
  process.once("SIGINT", () => {
    if (!closeTx) say(`\nStopped with the channel open. Get Pepe's money back from the repo root:\n  LEASH_DATA_DIR=${dataDir()} pnpm reclaim`);
    process.exit(130);
  });
  const store = Store.memory();
  const http = createServer();
  const credentials: string[] = [];
  try {
    await checkOpened(s, saved.channel);
    const base = await serve(s, saved.channel, store, http, credentials);
    const receipts = await pay(s, saved, base);
    const latest = await latestVoucher(s, saved.channel, store);
    const [pepe, provider] = await Promise.all([usdcBalance(s, s.dep.pepeAccount), usdcBalance(s, s.dep.provider)]);
    closeTx = await closeWithSdk(s, store, saved.channel);
    say(`   close tx  ${closeTx}`);
    say(`             ${txLink(closeTx)}`);
    const withdrawn = await checkClosed(s, saved.channel, latest, { pepe, provider });
    book().patch(saved.channel, { status: "closed", closeTx });

    say(`Done: ${receipts.length} answers paid off-chain through the MPP SDK, 2 transactions on-chain.`);
    say(`   open  ${txLink(saved.openTx!)}`);
    say(`   close ${txLink(closeTx)}`);
    const runFile = join(dataDir(), "mpp-interop-run.json");
    writeJson(runFile, {
      date: new Date().toISOString(),
      network: NETWORK,
      sdk: { "@stellar/mpp": sdkSpec["@stellar/mpp"], mppx: sdkSpec.mppx },
      pepeAccount: s.dep.pepeAccount,
      channelGuard: s.dep.channelGuard,
      provider: s.dep.provider,
      channel: saved.channel,
      openTx: saved.openTx,
      closeTx,
      deposit: DEPOSIT.toString(),
      pricePerAnswer: PRICE.toString(),
      receipts,
      credentials,
      latestVoucher: { amount: latest.amount.toString(), signature: latest.signature },
      providerWithdrew: withdrawn.toString(),
    });
    say(`   record ${runFile}`);
  } catch (e) {
    if (!closeTx) await recover(s, store, saved.channel);
    throw e;
  } finally {
    http.close();
  }
}

main().then(
  () => process.exit(0),
  (e: unknown) => {
    console.error(`\nFailed: ${(e as Error).message}`);
    process.exit(1);
  },
);
