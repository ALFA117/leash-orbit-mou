/**
 * Runs the user journeys for real on Stellar testnet, one after another, and checks every
 * transaction on Horizon before it reports it:
 *
 *   ./scripts/run.sh                       # once, in a clone of its own: deploys a fresh copy
 *   pnpm exec tsx scripts/use-cases.ts     # then this (about 8 minutes)
 *
 *   --only 2,3,6        only these cases (they run in the script's order; a case that needs an open channel opens one,
 *                       and case 19 needs case 6 in the same run)
 *   --port 9061         the provider's port; the gateway uses the next one, the demo the one after
 *   --out runs.json     where the results go (default: $LEASH_DATA_DIR/use-cases.json)
 *   --deploy-log <file> the output of run.sh, so case 1 can check the deploy's own transactions
 *   --list              the cases, and nothing else
 *
 * It sends real testnet transactions from the deployment of this checkout, changes the owner's
 * settings, and rotates Pepe's voucher key. So it refuses to run on the project's own live deployments.
 *
 * It puts each setting back, also after Ctrl-C or kill: wait for it to exit. After kill -9 it cannot,
 * and the next run says what is still changed. The new voucher key is saved as
 * .env.testnet.vouchers.next-<time> before the owner pins it, and the old key file is kept as
 * .env.testnet.vouchers.prev-<time>.
 *
 * Wherever the project has a command for the step, this runs that command and reads its output.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import { Pepe } from "../src/agent/pepe.ts";
import { type Actors, loadActors } from "../src/lib/actors.ts";
import { CommitmentSigner, directTransfer, openChannel, readChannel } from "../src/lib/channel.ts";
import { dataDir, type Deployment, loadDeployment, ROOT, secretsFile } from "../src/lib/config.ts";
import { explain } from "../src/lib/explain.ts";
import { formatUsdc, type GuardStatus, loadOwner, readParams, readStatus, type OwnerActors } from "../src/owner/owner.ts";
import { simulateOnly } from "../src/demo/attacks.ts";

const HORIZON = "https://horizon-testnet.stellar.org";

// ---------- pure parts (test/use-cases.test.ts) ----------

/** Pepe v6, public Pepe v6 and their guards: this script changes settings and spends, so never on these. */
export const LIVE_CONTRACTS: readonly string[] = [
  "CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X",
  "CCPRJCZO64T7F3NMDBLZ4GNTCF7TS3PS4BZFFOD2KHIGEKF5RXOOITYU",
  "CAH2QQDHBL7TDUMKMBTA5JRBJ53OOFGCTNCXRWUOCYBCA4FUTOKSY3TP",
];

/** Why this deployment must not be used, or undefined if it may. */
export function refuseLive(dep: { network: string; channelGuard: string; pepeAccount: string }): string | undefined {
  if (dep.network !== "testnet") return `this script runs on testnet only, not on ${dep.network}`;
  const live = [dep.channelGuard, dep.pepeAccount].find((c) => LIVE_CONTRACTS.includes(c));
  return live && `deployments/testnet.json is the project's live deployment (${live.slice(0, 8)}…): run ./scripts/run.sh in a clone of its own first`;
}

/** Every transaction hash in a command's output, in order, once each. Longer hex (a voucher signature) is not a hash. */
export function hashesIn(text: string): string[] {
  return [...new Set(text.match(/(?<![0-9a-fA-F])[0-9a-f]{64}(?![0-9a-fA-F])/g) ?? [])];
}

/** "channel-guard #4105 BudgetExceeded", as the commands print a refusal, or undefined. */
export function refusalIn(text: string): string | undefined {
  return text.match(/(?:channel-guard|pepe-account) #\d{4} [A-Za-z]+/)?.[0];
}

export interface Answer {
  tokens: number;
  vouchers: number;
  paidUsdc: number;
  openTx?: string;
  channel?: string;
  topUpTx?: string;
}

/** What `pnpm agent` said about its answer, or undefined if it printed no summary line. */
export function parseAgent(out: string): Answer | undefined {
  const m = out.match(/· (\d+) tokens, (\d+) vouchers signed off-chain.*?paid ([\d.e-]+) USDC/);
  if (!m) return undefined;
  const open = out.match(/channel (C[A-Z2-7]{55}) open, tx ([0-9a-f]{64})/);
  const top = out.match(/topped the channel up .* tx ([0-9a-f]{64})/);
  return { tokens: Number(m[1]), vouchers: Number(m[2]), paidUsdc: Number(m[3]), ...(open ? { channel: open[1], openTx: open[2] } : {}), ...(top ? { topUpTx: top[1] } : {}) };
}

/** "2,3,17" -> {2, 3, 17}. Undefined means every case. */
export function parseOnly(text: string | undefined, known: readonly number[]): Set<number> | undefined {
  if (text === undefined) return undefined;
  const ids = text.split(",").map((t) => t.trim());
  for (const t of ids) if (!/^\d+$/.test(t) || !known.includes(Number(t))) throw new Error(`--only "${t}": the cases are ${known.join(", ")}`);
  return new Set(ids.map(Number));
}

/** The flags in the header above. An unknown one, or one without its value, throws: ignored, it would run every case. */
export function parseArgs(argv: readonly string[]): { list: boolean; only?: string; port: number; out?: string; deployLog?: string } {
  const values: Record<string, string> = {};
  let list = false;
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i]!;
    if (name === "--list") {
      list = true;
      continue;
    }
    if (!["--only", "--port", "--out", "--deploy-log"].includes(name)) throw new Error(`unknown option "${name}"\n${USAGE}`);
    const value = argv[++i];
    if (!value || value.startsWith("--")) throw new Error(`${name} needs a value\n${USAGE}`);
    values[name] = value;
  }
  const port = values["--port"] ?? "9061";
  // The gateway and the demo use the next two ports.
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65_533) throw new Error(`--port "${port}": a whole number from 1 to 65533\n${USAGE}`);
  return { list, only: values["--only"], port: Number(port), out: values["--out"], deployLog: values["--deploy-log"] };
}
const USAGE = "usage: pnpm exec tsx scripts/use-cases.ts [--list] [--only 2,3,6] [--port 9061] [--out runs.json] [--deploy-log <file>]";

export interface Tx {
  label: string;
  hash: string;
  ledger?: number;
  at?: string;
  successful?: boolean;
}

export interface Run {
  id: number;
  title: string;
  expected: string;
  result: "passed" | "failed" | "not run";
  observed: string;
  refusals: string[];
  txs: Tx[];
}

/** A run passes only if its steps did and Horizon says every transaction it names succeeded. */
export function settle(run: Run): Run {
  const bad = run.txs.filter((t) => t.successful !== true);
  if (run.result !== "passed" || !bad.length) return run;
  return { ...run, result: "failed", observed: `${run.observed} | not successful on Horizon: ${bad.map((t) => t.hash).join(", ")}` };
}

/** What a run that was killed may have left changed: each owner setting that is not what the deployment file says. */
export function leftovers(s: Pick<GuardStatus, "frozen" | "params" | "providers">, dep: Pick<Deployment, "dailyLimit" | "merchants" | "provider" | "provider2">): string[] {
  const known = [dep.provider, dep.provider2];
  const extra = s.params.providers.filter((p) => !known.includes(p));
  return [
    ...(s.frozen ? ["Pepe is frozen (pnpm unfreeze)"] : []),
    ...(String(s.params.daily_limit) === dep.dailyLimit ? [] : [`the daily limit is ${usdc(s.params.daily_limit)} USDC, the deployment file says ${usdc(BigInt(dep.dailyLimit))}`]),
    ...(s.params.merchants.join() === (dep.merchants ?? []).join() ? [] : ["the merchants are not the ones in the deployment file"]),
    ...(extra.length ? [`${extra.join(", ")} is approved as a provider and is not in the deployment file`] : []),
    ...s.providers.filter((p) => p.limit !== undefined).map((p) => `provider ${p.address} has its own cap of ${usdc(p.limit!)} USDC`),
  ];
}

/** Base units as a USDC number the owner commands accept: 1n is "0.0000001", not "1e-7". */
export const usdc = (n: bigint): string => formatUsdc(n).replace(" USDC", "");

// ---------- stopping early ----------

let stopped: Error | undefined;
let reject: (e: Error) => void;
/** Rejects when the run is told to stop, and never resolves. */
const stopping = new Promise<never>((_, no) => (reject = no));
stopping.catch(() => {});
/** Settings that are changed right now. The script does not exit before each is back. */
const changing = new Set<Promise<void>>();
/** Ends each command that may be cut short. */
const cuttable = new Set<() => void>();

const goOn = () => {
  if (stopped) throw stopped;
};

/** Ctrl-C or kill ends the case that runs, but not before the owner's setting it changed is back. */
export function catchSignals(): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (stopped) return;
      stopped = new Error(`stopped by ${signal}`);
      console.error(`use-cases: ${signal}: putting the settings back first, wait for the script to exit`);
      for (const cut of cuttable) cut();
      reject(stopped);
    });
  }
}

/**
 * Changes a setting, runs `body`, and always puts the setting back. If both fail, the first failure is the
 * one reported. A signal cuts `body` short, never `set` or `back`.
 */
export function during(set: () => Promise<unknown>, body: () => Promise<unknown>, back: () => Promise<unknown>): Promise<void> {
  const work = (async () => {
    goOn();
    let first: unknown;
    try {
      await set();
      goOn();
      await Promise.race([body(), stopping]);
    } catch (e) {
      first = e;
    }
    try {
      await back();
    } catch (e) {
      throw first ?? e;
    }
    if (first !== undefined) throw first;
  })();
  changing.add(work);
  return work.finally(() => changing.delete(work));
}

export interface Rotation {
  /** Pepe's voucher key file. */
  file: string;
  secretHex: string;
  publicHex: string;
  /** The owner pins the new key. */
  pin(): Promise<unknown>;
  /** What to check while the new key is pinned and Pepe still has the old one. */
  between(): Promise<unknown>;
  /** The key that is pinned on-chain now, hex. */
  pinned(): Promise<string>;
}

/**
 * Pins a new voucher key, then installs it in Pepe's key file. The new secret is on disk before it is pinned:
 * without it Pepe cannot open a channel, and a run can be killed at any point.
 */
export async function rotateKey(o: Rotation): Promise<void> {
  const now = Date.now();
  const next = `${o.file}.next-${now}`;
  const text = readFileSync(o.file, "utf8").replace(/^COMMITMENT_SECRET_HEX=.*$/m, `COMMITMENT_SECRET_HEX=${o.secretHex}`);
  check(text.includes(o.secretHex), `${o.file} has no COMMITMENT_SECRET_HEX line`);
  writeFileSync(next, text, { mode: 0o600 });
  console.log(`        the new voucher key is in ${next} until it is installed`);
  await during(o.pin, o.between, async () => {
    // Not pinned: Pepe keeps the old key. The new file stays, in case the owner's call lands later.
    if ((await o.pinned()) !== o.publicHex) return;
    copyFileSync(o.file, `${o.file}.prev-${now}`);
    renameSync(next, o.file);
  });
}

// ---------- running commands ----------

interface Done {
  code: number | null;
  out: string;
}

type Env = Record<string, string>;

/**
 * Runs a project command to its end and returns what it printed (stdout and stderr together). It has its own
 * process group, so Ctrl-C reaches only this script, which cuts the command short unless it is an `owner` one.
 */
async function run(cmd: string, args: string[], env: Env = {}, owner = false): Promise<Done> {
  if (!owner) goOn();
  const p = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, detached: true });
  const cut = () => void killGroup(p, "SIGTERM");
  if (!owner) cuttable.add(cut);
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  try {
    return await new Promise((resolve, reject) => {
      p.on("error", reject);
      p.on("close", (code) => resolve({ code, out }));
    });
  } finally {
    cuttable.delete(cut);
  }
}

function killGroup(p: ChildProcess, signal: NodeJS.Signals): void {
  try {
    process.kill(-p.pid!, signal);
  } catch {
    /* already gone */
  }
}

interface ServerProc {
  log(): string;
  stop(): Promise<void>;
}

/** Starts a long-running command in its own process group and waits for `ready` in its output. */
async function start(args: string[], ready: RegExp, env: Env): Promise<ServerProc> {
  goOn();
  const p: ChildProcess = spawn("pnpm", args, { cwd: ROOT, env: { ...process.env, ...env }, detached: true });
  let out = "";
  p.stdout!.on("data", (d) => (out += d));
  p.stderr!.on("data", (d) => (out += d));
  const gone = new Promise<void>((r) => p.on("close", () => r()));
  const stop = async () => {
    killGroup(p, "SIGKILL");
    await gone;
    running.delete(stop);
  };
  running.add(stop);
  for (const until = Date.now() + 40_000; Date.now() < until; await sleep(200)) {
    if (ready.test(out)) return { log: () => out, stop };
    if (p.exitCode !== null) break;
  }
  await stop();
  throw new Error(`pnpm ${args.join(" ")} did not start: ${out.trim().split("\n").pop()}`);
}

const running = new Set<() => Promise<void>>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function check(cond: unknown, what: string): asserts cond {
  if (!cond) throw new Error(what);
}

// ---------- the cases ----------

interface Ctx {
  a: Actors;
  owner: OwnerActors;
  port: number;
  deployLog?: string;
  /** Set by case 6, read by case 19. */
  closed?: { close: string; open?: string };
  /** Starts `pnpm provider` unless one runs. */
  provider(env?: Env): Promise<ServerProc>;
  stopProvider(): Promise<void>;
  tx(label: string, hash: string): void;
  refused(what: string): void;
}

interface Case {
  id: number;
  title: string;
  expected: string;
  run(c: Ctx): Promise<string>;
}

/** What a whole run needs of the daily budget, with some room. */
const NEEDS = 18_000_000n;

/** What one answer costs at most: AGENT's 100 tokens at 0.0001 USDC. With less left, `pnpm agent` tops the channel up. */
const ONE_ANSWER = 100_000n;

/** Whether the next answer fits in this channel with no open and no top-up. */
export const roomForAnswer = (ch: { deposited: bigint; signed: string } | undefined): boolean => ch !== undefined && ch.deposited - BigInt(ch.signed) >= ONE_ANSWER;

/** Small amounts: a whole run uses about 1.7 USDC of the 5 USDC daily budget. 0.025 USDC pays 250 tokens. */
const AGENT: Env = { DEPOSIT_USDC: "0.025", MAX_TOKENS: "100" };
const LONG = "Explain in about 150 words what a payment channel is.";

const agent = (c: Ctx, prompt = LONG, env: Env = {}) => run("pnpm", ["-s", "agent", prompt], { ...AGENT, PORT: String(c.port), ...env });
const ownerCmd = (...args: string[]) => run("pnpm", ["-s", "run", "owner", ...args], {}, true);

/** Runs `pnpm agent`, which must answer. Records the open and top-up it made. */
async function answer(c: Ctx, prompt?: string, env?: Env): Promise<Answer> {
  const r = await agent(c, prompt, env);
  const x = parseAgent(r.out);
  check(r.code === 0 && x, `pnpm agent exited ${r.code}: ${r.out.trim().split("\n").slice(-2).join(" ")}`);
  if (x.openTx) c.tx("Pepe opens the channel", x.openTx);
  if (x.topUpTx) c.tx("Pepe tops the channel up", x.topUpTx);
  return x;
}

/** Runs an owner command that must send one transaction. */
async function ownerTx(c: Ctx, label: string, ...args: string[]): Promise<void> {
  const r = await ownerCmd(...args);
  const [hash] = hashesIn(r.out);
  check(r.code === 0 && hash, `pnpm run owner ${args.join(" ")} exited ${r.code}: ${r.out.trim()}`);
  c.tx(label, hash);
}

/** `attempt` must be refused with this channel-guard code. */
export async function mustRefuse(c: { a: { dep: { channelGuard: string } }; refused(what: string): void }, what: string, code: number, attempt: () => Promise<unknown>): Promise<void> {
  let by: string;
  try {
    await attempt();
    by = "nothing: it went through";
  } catch (e) {
    by = explain(e, c.a.dep.channelGuard).by;
  }
  check(by.includes(`#${code}`), `${what}: expected channel-guard #${code}, got ${by}`);
  c.refused(`${what}: ${by}`);
}

/** Why a case failed: a refusal by its name, anything else by its message. */
function failure(e: unknown, guard: string): string {
  const x = explain(e, guard);
  return x.by === "client" ? x.detail : `refused by ${x.by}`;
}

/** The agent command must exit 1 with this code. */
async function agentRefused(c: Ctx, what: string, code: number, env?: Env): Promise<void> {
  const r = await agent(c, LONG, env);
  const by = refusalIn(r.out);
  check(r.code === 1 && by?.includes(`#${code}`), `${what}: expected exit 1 with #${code}, got exit ${r.code}: ${r.out.trim().split("\n").slice(-2).join(" ")}`);
  c.refused(`${what}: ${by}`);
}

const status = (c: Ctx) => readStatus(c.owner);
const usdcBalance = async (c: Ctx, who: string) => (await c.a.sb.read(c.a.dep.usdc, "balance", new Address(who).toScVal())) as bigint;
const seq = async (c: Ctx, who: string) => (await c.a.sb.server.getAccount(who)).sequenceNumber();
const pay = (c: Ctx, to: string, amount: bigint, simulate = false) => directTransfer(simulate ? simulateOnly(c.a.sb) : c.a.sb, c.a.agent, to, amount);
const merchantOf = (c: Ctx) => {
  const m = c.a.dep.merchants?.[0];
  check(m, "this deployment approves no merchant (deployed with MERCHANTS=none)");
  return m;
};
/**
 * The channel Pepe would pay through now, or undefined. Pepe's book learns that the provider closed a
 * channel only at Pepe's next question, so the chain is asked too.
 */
async function channelNow(c: Ctx, provider?: string) {
  const ch = new Pepe(c.a).current(provider);
  if (!ch) return undefined;
  const st = await readChannel(c.a.sb, ch.channel);
  return st.balance > 0n && st.closeEffectiveAt === undefined ? { ...ch, deposited: st.deposited } : undefined;
}
const postJson = async (url: string) => {
  const r = await fetch(url, { method: "POST" });
  const text = await r.text();
  check(r.ok, `${url} answered ${r.status}: ${text}`);
  return JSON.parse(text) as { hash: string };
};

/** The provider cashes Pepe's channel with the /close route, as docs/SELL-PER-TOKEN.md step 5 does. */
async function cash(c: Ctx): Promise<{ channel: string; hash: string; toProvider: bigint; toPepe: bigint }> {
  const ch = await channelNow(c);
  check(ch, "no open channel to cash");
  const before = await Promise.all([usdcBalance(c, c.a.dep.provider), usdcBalance(c, c.a.dep.pepeAccount)]);
  const { hash } = await postJson(`http://127.0.0.1:${c.port}/close?channel=${ch.channel}`);
  c.tx("The provider closes with the last voucher", hash);
  const after = await Promise.all([usdcBalance(c, c.a.dep.provider), usdcBalance(c, c.a.dep.pepeAccount)]);
  check(after[0] - before[0] === BigInt(ch.signed), `the provider got ${after[0] - before[0]}, Pepe had signed ${ch.signed}`);
  return { channel: ch.channel, hash, toProvider: after[0] - before[0], toPepe: after[1] - before[1] };
}

async function reclaim(c: Ctx): Promise<string> {
  const r = await run("pnpm", ["-s", "reclaim"]);
  check(r.code === 0, `pnpm reclaim exited ${r.code}: ${r.out.trim()}`);
  for (const h of r.out.matchAll(/^close_start ([0-9a-f]{64})/gm)) c.tx("Pepe starts the close alone", h[1]!);
  for (const h of r.out.matchAll(/^refund\s+([0-9a-f]{64})/gm)) c.tx("Pepe takes the rest back", h[1]!);
  return r.out;
}

/** Leaves Pepe with no open channel, so the next payment needs a new one. A channel nothing was signed on is reclaimed. */
async function noChannel(c: Ctx): Promise<void> {
  const ch = await channelNow(c);
  if (ch) await (BigInt(ch.signed) > 0n ? cash(c) : reclaim(c));
}

/** The demo's /api/ask: the events it streamed. */
async function demoAsk(port: number, p: string, prompt: string): Promise<{ tokens: number; paid: string; vouchers: number }> {
  const r = await fetch(`http://127.0.0.1:${port}/api/ask?p=${p}&max=60&prompt=${encodeURIComponent(prompt)}`, { method: "POST" });
  const text = await r.text();
  const done = text.match(/event: done\ndata: (.*)/)?.[1];
  check(done, `the demo gave no answer from provider ${p}: ${text.slice(-300)}`);
  return JSON.parse(done) as { tokens: number; paid: string; vouchers: number };
}

const gatewayPort = (c: Ctx) => String(c.port + 1);
const startGateway = (c: Ctx) => start(["-s", "gateway"], /OpenAI-style API on/, { PORT: String(c.port), GATEWAY_PORT: gatewayPort(c), DEPOSIT_USDC: "0.025" });
const chat = (c: Ctx, body: object, signal?: AbortSignal) =>
  fetch(`http://127.0.0.1:${gatewayPort(c)}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
const gatewayTxs = (c: Ctx, log: string) => {
  for (const m of log.matchAll(/channel C\w{55} open, tx ([0-9a-f]{64})/g)) c.tx("Pepe opens the channel", m[1]!);
  for (const m of log.matchAll(/topped the channel up .* tx ([0-9a-f]{64})/g)) c.tx("Pepe tops the channel up", m[1]!);
};

/** In the order they run, so each leaves what the next one needs. */
export const CASES: Case[] = [
  {
    id: 1,
    title: "Deploy from zero",
    expected: "new contracts and identities; every deploy transaction succeeds; the rules on-chain match deployments/testnet.json",
    async run(c) {
      const { dep } = c.a;
      const p = await readParams(c.owner);
      check(p.factory === dep.factory && p.token === dep.usdc && p.providers.includes(dep.provider), "the guard's factory, token or provider differ from the file");
      check(String(p.max_payment) === dep.maxPayment && p.merchants.join() === (dep.merchants ?? []).join(), "the guard's merchants differ from the file");
      let n = 0;
      if (c.deployLog) {
        const text = readFileSync(c.deployLog, "utf8");
        for (const m of text.matchAll(/^\s*(.+?): https:\/\/stellar\.expert\/explorer\/testnet\/tx\/([0-9a-f]{64})/gm)) {
          c.tx(m[1]!, m[2]!);
          n++;
        }
        const approve = text.match(/approved \w+ by the owner in ([0-9a-f]{64})/)?.[1];
        if (approve) c.tx("the owner approves a second provider", approve);
        check(n > 5 && approve, "the deploy log names too few transactions");
      }
      return `guard ${dep.channelGuard}, account ${dep.pepeAccount}, ${p.providers.length} providers, ${p.merchants.length} merchant(s)${n ? "" : " (no --deploy-log: the deploy's own transactions were not checked)"}`;
    },
  },
  {
    id: 2,
    title: "Pay one answer per token",
    expected: "Pepe opens a 0.025 USDC channel through channel-guard and signs a voucher per batch; paid = tokens x 0.0001 USDC",
    async run(c) {
      await c.provider();
      await noChannel(c);
      const x = await answer(c);
      check(x.openTx, "no channel was opened");
      check(Math.round(x.paidUsdc * 1e7) === x.tokens * 1000, `paid ${x.paidUsdc} for ${x.tokens} tokens`);
      return `${x.tokens} tokens, ${x.vouchers} vouchers, ${x.paidUsdc} USDC, channel ${x.channel}`;
    },
  },
  {
    id: 3,
    title: "Second answer on the same channel",
    expected: "paid with vouchers only: no transaction from Pepe's fee account or from the provider",
    async run(c) {
      await c.provider();
      // On its own this case has no first answer, or too little left for a second one: pay that answer now.
      if (!roomForAnswer(await channelNow(c))) await answer(c);
      const before = (await channelNow(c))?.channel;
      const who = [c.a.sb.submitter.publicKey(), c.a.dep.provider];
      const s0 = await Promise.all(who.map((w) => seq(c, w)));
      const x = await answer(c);
      const s1 = await Promise.all(who.map((w) => seq(c, w)));
      check(!x.openTx && !x.topUpTx && (await channelNow(c))?.channel === before, "it opened or topped up a channel");
      check(s0.join() === s1.join(), "a sequence number moved: something was sent");
      return `${x.tokens} tokens, ${x.vouchers} vouchers, ${x.paidUsdc} USDC; both sequence numbers unchanged (${s0.join(", ")})`;
    },
  },
  {
    id: 4,
    title: "Top up a nearly empty channel",
    expected: "when less than one full answer is left, Pepe adds 0.025 USDC to the same channel, counted in the daily budget",
    async run(c) {
      await c.provider();
      for (let i = 0; i < 4; i++) {
        const before = await channelNow(c);
        const spent0 = (await status(c)).spentToday;
        const x = await answer(c);
        if (!x.topUpTx) continue;
        const spent1 = (await status(c)).spentToday;
        const st = await readChannel(c.a.sb, before!.channel);
        check((await channelNow(c))?.channel === before!.channel && spent1 - spent0 === 250_000n, `spent today moved by ${spent1 - spent0}`);
        return `${usdc(BigInt(st.deposited) - 250_000n - BigInt(before!.signed))} USDC was left; after the top-up ${usdc(st.deposited)} USDC deposited in ${before!.channel}; spent today +0.025`;
      }
      throw new Error("4 answers did not use up the channel");
    },
  },
  {
    id: 6,
    title: "The provider cashes the last voucher",
    expected: "one close: the provider gets exactly what Pepe signed, the rest goes back to Pepe",
    async run(c) {
      await c.provider();
      if (!(await channelNow(c))) await answer(c);
      const open = (await channelNow(c))!.openTx;
      const r = await cash(c);
      c.closed = { close: r.hash, open };
      check((await readChannel(c.a.sb, r.channel)).balance === 0n, "the channel still holds money");
      return `${usdc(r.toProvider)} USDC to the provider, ${usdc(r.toPepe)} USDC back to Pepe, channel ${r.channel} empty`;
    },
  },
  {
    id: 19,
    title: "Verify a close from public data",
    expected: "pnpm verify-close passes every check for the close of case 6",
    async run(c) {
      check(c.closed?.open, "needs case 6 in the same run");
      const r = await run("pnpm", ["-s", "verify-close", c.closed.close, "--open", c.closed.open]);
      const line = r.out.match(/\d+ of \d+ checks passed.*/)?.[0];
      check(r.code === 0 && line, `exit ${r.code}: ${r.out.trim()}`);
      return line;
    },
  },
  {
    id: 5,
    title: "Pay an approved merchant directly",
    expected: "one transfer of 0.01 USDC from Pepe's account to the merchant, counted in the daily budget",
    async run(c) {
      const m = merchantOf(c);
      const [b0, s0] = [await usdcBalance(c, m), (await status(c)).spentToday];
      c.tx("Pepe pays the merchant 0.01 USDC", (await pay(c, m, 100_000n)).hash);
      const [b1, s1] = [await usdcBalance(c, m), (await status(c)).spentToday];
      check(b1 - b0 === 100_000n && s1 - s0 === 100_000n, `the merchant got ${b1 - b0}, spent today moved by ${s1 - s0}`);
      return `the merchant ${m} received 0.01 USDC; spent today +0.01`;
    },
  },
  {
    id: 10,
    title: "Approve and remove a merchant",
    expected: "before: #4116; approved: the payment goes through; removed: #4116 again",
    async run(c) {
      const first = merchantOf(c);
      // The provider's account has a USDC trustline and is not a merchant until the owner says so.
      const next = c.a.dep.provider;
      const cap = usdc(BigInt(c.a.dep.maxPayment ?? 0));
      await mustRefuse(c, "before approval", 4116, () => pay(c, next, 100_000n));
      await during(
        () => ownerTx(c, "the owner approves the merchant", "merchants", `${first},${next}`, cap),
        async () => c.tx("Pepe pays the new merchant 0.01 USDC", (await pay(c, next, 100_000n)).hash),
        () => ownerTx(c, "the owner removes the merchant", "merchants", first, cap),
      );
      await mustRefuse(c, "after removal", 4116, () => pay(c, next, 100_000n));
      return `${next} could be paid only while it was on the list`;
    },
  },
  {
    id: 9,
    title: "Approve and remove a provider",
    expected: "before: #4104; approved: Pepe can open a channel to it; removed: #4104 again",
    async run(c) {
      const next = Keypair.random().publicKey();
      const open = () => openChannel(simulateOnly(c.a.sb), c.a.agent, { provider: next, amount: 100_000n, refundWaitingPeriod: 12, commitment: c.a.commitment });
      await mustRefuse(c, "before approval", 4104, open);
      await during(
        () => ownerTx(c, "the owner approves the provider", "approve", next),
        open,
        () => ownerTx(c, "the owner removes the provider", "remove", next),
      );
      await mustRefuse(c, "after removal", 4104, open);
      return `an open to ${next} was accepted (simulated, not sent) only while it was approved`;
    },
  },
  {
    id: 12,
    title: "Freeze and unfreeze",
    expected: "frozen: no channel and no direct payment (#4114); unfrozen: Pepe pays again with nothing else to set",
    async run(c) {
      await c.provider();
      await noChannel(c);
      const flip = async (cmd: "freeze" | "unfreeze") => {
        const r = await run("pnpm", ["-s", cmd], {}, true);
        const [hash] = hashesIn(r.out);
        check(r.code === 0 && hash, `pnpm ${cmd} exited ${r.code}: ${r.out}`);
        c.tx(`the owner ${cmd}s Pepe`, hash);
      };
      await during(
        () => flip("freeze"),
        async () => {
          await agentRefused(c, "pnpm agent while frozen", 4114);
          await mustRefuse(c, "a direct payment while frozen", 4114, () => pay(c, merchantOf(c), 100_000n));
        },
        () => flip("unfreeze"),
      );
      const x = await answer(c);
      return `after the unfreeze, ${x.tokens} tokens for ${x.paidUsdc} USDC on a new channel`;
    },
  },
  {
    id: 7,
    title: "The provider vanishes",
    expected: "Pepe closes alone, waits 12 ledgers and gets the whole deposit back, the uncashed vouchers included",
    async run(c) {
      await c.provider();
      if (!(await channelNow(c))) await answer(c);
      const ch = (await channelNow(c))!;
      // Reclaim takes back every channel to this provider that still holds money, an older one included.
      let held = 0n;
      for (const x of new Pepe(c.a).channels()) if (x.status === "open" || x.status === "closing") held += (await readChannel(c.a.sb, x.channel)).balance;
      await c.stopProvider(); // killed, never comes back during the wait
      const b0 = await usdcBalance(c, c.a.dep.pepeAccount);
      await reclaim(c);
      const back = (await usdcBalance(c, c.a.dep.pepeAccount)) - b0;
      check(back === held, `${back} came back of ${held}`);
      return `${usdc(back)} USDC back to Pepe, although it had signed vouchers for ${usdc(BigInt(ch.signed))} USDC: the provider was not there to cash them`;
    },
  },
  {
    id: 11,
    title: "Lower the daily limit",
    expected: "with less budget left than the deposit, the open is refused with #4105; with the limit back, it passes",
    async run(c) {
      await c.provider();
      await noChannel(c);
      const s = await status(c);
      const low = s.spentToday + 100_000n > s.params.max_payment ? s.spentToday + 100_000n : s.params.max_payment;
      // A deposit 0.01 USDC over what the lowered limit leaves.
      const deposit = usdc(low - s.spentToday + 100_000n);
      await during(
        () => ownerTx(c, `the owner lowers the daily limit to ${usdc(low)} USDC`, "limit", usdc(low)),
        () => agentRefused(c, `a ${deposit} USDC open with ${usdc(low - s.spentToday)} USDC left`, 4105, { DEPOSIT_USDC: deposit }),
        () => ownerTx(c, "the owner puts the limit back", "limit", usdc(s.params.daily_limit)),
      );
      const x = await answer(c);
      return `limit ${usdc(s.params.daily_limit)} -> ${usdc(low)} -> ${usdc(s.params.daily_limit)} USDC; then ${x.tokens} tokens paid`;
    },
  },
  {
    id: 15,
    title: "Hit one provider's share",
    expected: "over the provider's own cap the app gets HTTP 402 with #4112, although the daily budget has room",
    async run(c) {
      await c.provider();
      await noChannel(c);
      const spent = (await status(c)).providers.find((p) => p.address === c.a.dep.provider)!.spentToday;
      const g = await startGateway(c);
      const body = { model: "leash", max_tokens: 60, messages: [{ role: "user", content: "Say hello in five words." }] };
      try {
        await during(
          () => ownerTx(c, "the owner caps the provider", "provider-limit", c.a.dep.provider, usdc(spent + 100_000n)),
          async () => {
            const r = await chat(c, body);
            const text = ((await r.json()) as { error?: { message: string } }).error?.message ?? "an answer";
            check(r.status === 402 && text.includes("#4112"), `the gateway answered ${r.status}: ${text}`);
            c.refused(`the gateway while capped: HTTP 402, ${text}`);
          },
          () => ownerTx(c, "the owner removes the cap", "provider-limit", c.a.dep.provider, "0"),
        );
        const ok = await chat(c, body);
        check(ok.status === 200, `after the cap was removed the gateway answered ${ok.status}: ${await ok.text()}`);
      } finally {
        gatewayTxs(c, g.log());
        await g.stop();
      }
      return `cap ${usdc(spent + 100_000n)} USDC with ${usdc(spent)} spent: refused; without the cap the same request was answered`;
    },
  },
  {
    id: 16,
    title: "An OpenAI-style app through the gateway",
    expected: "the official SDK streams an answer; the app sees what it paid",
    async run(c) {
      await c.provider();
      const g = await startGateway(c);
      try {
        const r = await run("pnpm", ["-s", "example"], { OPENAI_BASE_URL: `http://127.0.0.1:${gatewayPort(c)}/v1` });
        const line = r.out.match(/\d+ tokens, [\d.e-]+ USDC, \d+ vouchers/)?.[0];
        check(r.code === 0 && line, `pnpm example exited ${r.code}: ${r.out.trim()}`);
        return `${line} on channel ${(await channelNow(c))?.channel}`;
      } finally {
        gatewayTxs(c, g.log());
        await g.stop();
      }
    },
  },
  {
    id: 8,
    title: "The user cancels mid-answer",
    expected: "the spending stops, what arrived is paid, and the same channel serves the next answer",
    async run(c) {
      await c.provider();
      const g = await startGateway(c);
      try {
        const stop = new AbortController();
        const r = await chat(c, { model: "leash", stream: true, max_tokens: 200, messages: [{ role: "user", content: "Write a long story about a small moon." }] }, stop.signal);
        check(r.ok, `the gateway answered ${r.status}: ${r.ok ? "" : await r.text()}`);
        let chunks = 0;
        try {
          for await (const _ of r.body as unknown as AsyncIterable<Uint8Array>) if (++chunks === 12) stop.abort();
        } catch {
          /* the abort */
        }
        await sleep(2_000);
        const signed = (await channelNow(c))!.signed;
        const paid = (await (await fetch(`http://127.0.0.1:${gatewayPort(c)}/leash`)).json()) as { tokens: number; paid_usdc: number };
        check(paid.tokens > 0 && paid.tokens < 200, `the gateway counted ${paid.tokens} tokens`);
        await sleep(3_000);
        check((await channelNow(c))!.signed === signed, "Pepe kept paying after the cancel");
        const ch = (await channelNow(c))!.channel;
        const next = await chat(c, { model: "leash", max_tokens: 30, messages: [{ role: "user", content: "Say hello." }] });
        check(next.ok && (await channelNow(c))!.channel === ch, `the next request answered ${next.status}: ${next.ok ? "on another channel" : await next.text()}`);
        return `cancelled after ${paid.tokens} of 200 tokens, ${paid.paid_usdc} USDC paid, nothing more signed; the next answer used the same channel`;
      } finally {
        gatewayTxs(c, g.log());
        await g.stop();
      }
    },
  },
  {
    id: 13,
    title: "Change the voucher key",
    expected: "Pepe leaves the channel of the old key and opens one for the new key; the old one is closed and nothing is lost",
    async run(c) {
      await c.provider();
      if (!(await channelNow(c))) await answer(c);
      const old = (await channelNow(c))!;
      const next = CommitmentSigner.random();
      const { dep } = c.a;
      await rotateKey({
        file: secretsFile("vouchers"),
        secretHex: next.secretHex,
        publicHex: next.publicHex,
        async pin() {
          // There is no owner command for this: the same call the owner commands make, by hand.
          const tx = await c.owner.sb.invoke(dep.channelGuard, "set_commitment_key", [xdr.ScVal.scvBytes(Buffer.from(next.publicHex, "hex")), xdr.ScVal.scvU32(dep.agentRuleId), new Address(dep.pepeAccount).toScVal()], c.owner.owner);
          c.tx("the owner pins a new voucher key", tx.hash);
        },
        async between() {
          const stale = await agent(c);
          check(stale.code === 1 && /install the new voucher key/.test(stale.out), `with the old key, pnpm agent exited ${stale.code}: ${stale.out.trim()}`);
        },
        pinned: async () => Buffer.from((await readParams(c.owner)).commitment_key).toString("hex"),
      });
      c.a = loadActors();
      const x = await answer(c);
      check(x.channel && x.channel !== old.channel, "Pepe did not open a new channel");
      const out = await reclaim(c);
      check((await readChannel(c.a.sb, old.channel)).balance === 0n && (await readChannel(c.a.sb, x.channel)).balance === 0n, "a channel still holds money");
      // The provider was online: it cashed its vouchers during the wait, the old key's included.
      const took = out.match(new RegExp(`channel ${old.channel}: ([\\d.e-]+) USDC cashed`))?.[1];
      check(took !== undefined && Math.round(Number(took) * 1e7) === Number(old.signed), `the provider cashed ${took} of ${old.signed} on the old channel`);
      return `old channel ${old.channel}: the provider still cashed ${took} USDC with the old key's voucher; new channel ${x.channel} paid ${x.paidUsdc} USDC`;
    },
  },
  {
    id: 17,
    title: "Sell per token, prompt included",
    expected: "docs/SELL-PER-TOKEN.md with its own prices: Pepe refuses until it raises its ceilings, then pays prompt and answer; /close cashes both",
    async run(c) {
      await c.stopProvider();
      const p = await c.provider({ PRICE_PER_TOKEN: "2000", INPUT_PRICE_PER_TOKEN: "500", MAX_INPUT_TOKENS: "200" });
      const no = await agent(c, LONG);
      check(no.code === 1 && /asks 2000 per token, more than the 1000 Pepe accepts/.test(no.out), `Pepe should refuse the price: ${no.out.trim()}`);
      c.refused("Pepe, before paying: the provider asks 2000 per token, more than the 1000 Pepe accepts");
      const x = await answer(c, LONG, { MAX_PRICE_PER_TOKEN: "2000", MAX_INPUT_PRICE_PER_TOKEN: "500", MAX_TOKENS: "60" });
      const input = Math.round(x.paidUsdc * 1e7) - x.tokens * 2000;
      check(input === Math.ceil(LONG.length / 5) * 500, `the prompt cost ${input} base units`);
      const listed = await (await fetch(`http://127.0.0.1:${c.port}/channels`)).text();
      check(listed.includes((await channelNow(c))!.channel), `/channels does not list the channel: ${listed}`);
      const r = await cash(c);
      check(/voucher \+/.test(p.log()), "the provider logged no voucher");
      await c.stopProvider();
      const open = c.a.dep && new Pepe(c.a).book.get(r.channel)?.openTx;
      if (open && open !== x.openTx) c.tx("Pepe opened the channel (during the refused try)", open);
      return `${x.tokens} tokens at 0.0002 plus ${input / 500} prompt tokens at 0.00005 = ${x.paidUsdc} USDC; ${usdc(r.toProvider)} cashed, ${usdc(r.toPepe)} back`;
    },
  },
  {
    id: 20,
    title: "Two providers in one session",
    expected: "one demo, one budget: each provider is paid on its own channel and cashes its own",
    async run(c) {
      check(c.a.provider2, "no second provider: run pnpm approve-provider");
      await c.stopProvider();
      const port = c.port + 2;
      const d = await start(["-s", "demo"], /Leash Orbit Mou demo on/, { PORT: String(port) });
      try {
        const [s0, x, y, s1] = [await status(c), await demoAsk(port, "a", "What is Stellar?"), await demoAsk(port, "b", "What is Soroban?"), await status(c)];
        const chs = [(await channelNow(c))!, (await channelNow(c, c.a.dep.provider2))!];
        check(chs[0] && chs[1] && chs[0].channel !== chs[1].channel, "the two providers share a channel");
        for (const [i, ch] of chs.entries()) if (ch.openTx) c.tx(`Pepe opens a channel to provider ${"AB"[i]}`, ch.openTx);
        for (const id of ["a", "b"]) c.tx(`provider ${id.toUpperCase()} cashes its channel`, (await postJson(`http://127.0.0.1:${port}/api/close?p=${id}`)).hash);
        return `A ${x.tokens} tokens (${usdc(BigInt(x.paid))} USDC), B ${y.tokens} tokens (${usdc(BigInt(y.paid))} USDC); spent today +${usdc(s1.spentToday - s0.spentToday)} for both`;
      } finally {
        await d.stop();
      }
    },
  },
  {
    id: 18,
    title: "All 11 attacks",
    expected: "11 of 11 blocked and the control payment allowed; exit 0",
    async run(c) {
      await c.provider();
      const r = await run("pnpm", ["-s", "attacks"], { PORT: String(c.port) });
      for (const m of r.out.matchAll(/channel C\w{55} open, tx ([0-9a-f]{64})/g)) c.tx("Pepe opens the channel the attacks use", m[1]!);
      for (const m of r.out.matchAll(/^(?:BLOCKED|OTHER REFUSAL|NOT RUN|NOT BLOCKED)\b.*\n\s+by (.*)$/gm)) c.refused(m[1]!);
      check(r.code === 0 && /11\/11 attacks blocked/.test(r.out), `exit ${r.code}: ${r.out.trim()}`);
      return r.out.match(/11\/11 attacks blocked[\s\S]*$/)![0].trim().replace(/\n/g, "; ");
    },
  },
  {
    id: 14,
    title: "Hit the daily limit",
    expected: "payments pass up to the last base unit of the budget; the next one is refused with #4105",
    async run(c) {
      const m = merchantOf(c);
      const s = await status(c);
      const limit = s.spentToday + 200_000n > s.params.max_payment ? s.spentToday + 200_000n : s.params.max_payment;
      let n = 0;
      await during(
        () => ownerTx(c, `the owner sets the daily limit to ${usdc(limit)} USDC`, "limit", usdc(limit)),
        async () => {
          for (let left = limit - s.spentToday; left > 0n; n++) {
            const amount = left < 100_000n ? left : 100_000n;
            c.tx(`payment ${n + 1}, ${usdc(amount)} USDC`, (await pay(c, m, amount)).hash);
            left -= amount;
          }
          check((await status(c)).spentToday === limit, "the budget is not used up");
          await mustRefuse(c, "one more base unit", 4105, () => pay(c, m, 1n));
        },
        () => ownerTx(c, "the owner puts the limit back", "limit", usdc(s.params.daily_limit)),
      );
      return `${n} payments used the budget exactly (${usdc(limit)} USDC spent of ${usdc(limit)}); 0.0000001 USDC more was refused`;
    },
  },
];

// ---------- main ----------

/** Horizon's record of the transaction. It can trail the RPC by a few seconds, so it is asked a few times. */
async function onHorizon(t: Tx): Promise<Tx> {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(`${HORIZON}/transactions/${t.hash}`).catch(() => undefined);
    if (r?.ok) {
      const j = (await r.json()) as { successful: boolean; ledger: number; created_at: string };
      return { ...t, successful: j.successful, ledger: j.ledger, at: j.created_at };
    }
    await sleep(2_000);
  }
  return t;
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.list) {
    for (const x of CASES) console.log(`${String(x.id).padStart(2)}  ${x.title}: ${x.expected}`);
    return 0;
  }
  const only = parseOnly(args.only, CASES.map((x) => x.id));
  const no = refuseLive(loadDeployment());
  if (no) {
    console.error(`use-cases: ${no}`);
    return 1;
  }
  if (!existsSync(secretsFile("owner"))) {
    console.error("use-cases: no owner key in this checkout: run ./scripts/run.sh first");
    return 1;
  }
  const out = args.out ?? join(dataDir(), "use-cases.json");
  const a = loadActors();
  let current: ServerProc | undefined;
  let txs: Tx[] = [];
  let refusals: string[] = [];
  const c: Ctx = {
    a,
    owner: loadOwner(),
    port: args.port,
    deployLog: args.deployLog,
    async provider(env = {}) {
      current ??= await start(["-s", "provider"], /^provider G/m, { PORT: String(c.port), ...env });
      return current;
    },
    async stopProvider() {
      await current?.stop();
      current = undefined;
    },
    tx: (label, hash) => void (txs.some((t) => t.hash === hash) || txs.push({ label, hash })),
    refused: (what) => void refusals.push(what),
  };
  const runs: Run[] = [];
  catchSignals();
  const s = await status(c);
  for (const x of leftovers(s, a.dep)) console.log(`warning: ${x}. An earlier run that was killed may have left it so`);
  const left = s.params.daily_limit - s.spentToday;
  if (left < NEEDS) console.log(`warning: ${left > 0n ? usdc(left) : "0"} USDC is left of today's budget and a whole run needs about ${usdc(NEEDS)}: cases may be refused with #4105 until 00:00 UTC, or until the owner raises the limit`);
  try {
    for (const x of CASES) {
      if (only && !only.has(x.id)) continue;
      if (stopped) break;
      txs = [];
      refusals = [];
      const t0 = Date.now();
      let r: Run;
      try {
        r = { id: x.id, title: x.title, expected: x.expected, result: "passed", observed: await Promise.race([x.run(c), stopping]), refusals, txs };
      } catch (e) {
        r = { id: x.id, title: x.title, expected: x.expected, result: "failed", observed: failure(e, c.a.dep.channelGuard), refusals, txs };
      }
      await Promise.allSettled(changing);
      r.txs = await Promise.all(txs.map(onHorizon));
      r = settle(r);
      runs.push(r);
      console.log(`${r.result.toUpperCase().padEnd(7)} ${x.id}. ${x.title} (${((Date.now() - t0) / 1000).toFixed(0)} s)\n        ${r.observed}`);
      for (const y of r.refusals) console.log(`        refused: ${y}`);
      for (const t of r.txs) console.log(`        ${t.successful ? "ok" : "??"} ${t.hash}  ${t.label}`);
    }
  } finally {
    for (const stop of [...running]) await stop();
  }
  const { dep } = c.a;
  writeFileSync(out, `${JSON.stringify({ at: new Date().toISOString(), network: dep.network, channelGuard: dep.channelGuard, pepeAccount: dep.pepeAccount, provider: dep.provider, provider2: dep.provider2, merchant: dep.merchants?.[0], runs }, null, 2)}\n`);
  const failed = runs.filter((r) => r.result !== "passed");
  if (stopped) console.log(`\n${stopped.message}: the other cases did not run. The settings this run changed are back, unless a line above says that failed.`);
  console.log(`\n${runs.length - failed.length} of ${runs.length} cases passed; ${runs.reduce((n, r) => n + r.txs.length, 0)} transactions checked on Horizon testnet. Results: ${out}`);
  return failed.length || stopped ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(`use-cases: ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
