/**
 * `pnpm run owner`: it loads the owner's key only (a run with only the owner's file present),
 * checks amounts and lists before it signs, and asks channel-guard for exactly the calls the
 * owner meant, signed through the owner rule. Against a fake Soroban client: nothing is sent.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { Address, Keypair, Networks, StrKey, type rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { Deployment } from "../src/lib/config.ts";
import type { SmartAccountAuth } from "../src/lib/soroban.ts";
import { Soroban } from "../src/lib/soroban.ts";
import {
  approveProvider,
  formatUsdc,
  keepAlive,
  loadOwner,
  type MoneyReader,
  moneyLines,
  type OwnerActors,
  parseAddressList,
  parseUsdc,
  readStatus,
  removeProvider,
  setDailyLimit,
  setFrozen,
  setMerchants,
  setProviderLimit,
  setTerms,
} from "../src/owner/owner.ts";

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const GUARD = contract(1);
const PEPE = contract(2);
const FACTORY = contract(5);
const TOKEN = contract(6);
const P1 = Keypair.random().publicKey();
const P2 = Keypair.random().publicKey();
const M1 = Keypair.random().publicKey();

// ---------- only the owner's file ----------

/** Runs `fn` while every file read goes through a fake disk that has only `files`. Returns the paths asked for. */
function withDisk<T>(files: Record<string, string>, fn: () => T): { result?: T; error?: unknown; asked: string[] } {
  const asked: string[] = [];
  const realRead = fs.readFileSync;
  const realExists = fs.existsSync;
  const find = (p: fs.PathOrFileDescriptor | fs.PathLike) => Object.keys(files).find((name) => String(p).endsWith(name));
  // config.ts imports these by name: syncBuiltinESMExports updates those bindings too.
  (fs as { readFileSync: unknown }).readFileSync = (p: fs.PathOrFileDescriptor) => {
    asked.push(String(p));
    const name = find(p);
    if (name === undefined) throw Object.assign(new Error(`ENOENT: ${String(p)}`), { code: "ENOENT" });
    return files[name];
  };
  (fs as { existsSync: unknown }).existsSync = (p: fs.PathLike) => {
    asked.push(String(p));
    return find(p) !== undefined;
  };
  syncBuiltinESMExports();
  try {
    return { result: fn(), asked };
  } catch (error) {
    return { error, asked };
  } finally {
    (fs as { readFileSync: unknown }).readFileSync = realRead;
    (fs as { existsSync: unknown }).existsSync = realExists;
    syncBuiltinESMExports();
  }
}

/** A deployment file and an owner file for a fresh owner key, as the deploy script writes them. */
function ownerOnlyDisk(ownerSeed = Buffer.alloc(32, 9), fileOwner = ownerSeed) {
  const pub = Buffer.from(Keypair.fromRawEd25519Seed(fileOwner).rawPublicKey()).toString("hex");
  const dep = { network: "testnet", rpcUrl: "https://rpc.invalid", networkPassphrase: Networks.TESTNET, channelGuard: GUARD, pepeAccount: PEPE, agentRuleId: 1, ownerRuleId: 0, ownerPublicKey: pub, ed25519Verifier: contract(3) };
  return { "deployments/testnet.json": JSON.stringify(dep), ".env.testnet.owner": `OWNER_SECRET_HEX=${ownerSeed.toString("hex")}\n` };
}

/** Clears every variable loadSecrets would take from the environment, for the length of `fn`. */
function cleanEnv<T>(fn: () => T): T {
  const saved = { ...process.env };
  for (const k of ["LEASH_NETWORK", "OWNER_SECRET_HEX", "FEE_PAYER_SECRET", "AGENT_SECRET_HEX", "SUBMITTER_SECRET", "COMMITMENT_SECRET_HEX"]) delete process.env[k];
  try {
    return fn();
  } finally {
    process.env = saved;
  }
}

test("loadOwner works with only the owner's file present, and never opens the agent's, the vouchers' or the provider's", () => {
  const run = cleanEnv(() => withDisk(ownerOnlyDisk(), () => loadOwner()));
  assert.equal(run.error, undefined, String(run.error));
  const o = run.result!;
  assert.equal(o.owner.ruleId, 0);
  assert.equal(o.owner.account, PEPE);
  // No fee payer secret: the owner's own key pays, as a G account.
  assert.equal(o.feePayer, Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey());
  const envFiles = run.asked.filter((p) => /\.env\./.test(p)).map((p) => p.slice(p.lastIndexOf("/") + 1));
  assert.deepEqual([...new Set(envFiles)], [".env.testnet.owner"]);
  for (const p of run.asked) assert.doesNotMatch(p, /\.env\.testnet(\.vouchers|\.provider)?$/);
});

test("loadOwner takes FEE_PAYER_SECRET for the fees when it is set", () => {
  const payer = Keypair.random();
  const disk = ownerOnlyDisk();
  disk[".env.testnet.owner"] += `FEE_PAYER_SECRET=${payer.secret()}\n`;
  const run = cleanEnv(() => withDisk(disk, () => loadOwner()));
  assert.equal(run.result?.feePayer, payer.publicKey());
});

test("loadOwner refuses a key that is not the deployment's owner", () => {
  const run = cleanEnv(() => withDisk(ownerOnlyDisk(Buffer.alloc(32, 9), Buffer.alloc(32, 8)), () => loadOwner()));
  assert.match(String(run.error), /OWNER_SECRET_HEX is not the owner of this deployment/);
});

test("loadOwner with no owner file says which key is missing", () => {
  const disk: Record<string, string> = ownerOnlyDisk();
  delete disk[".env.testnet.owner"];
  const run = cleanEnv(() => withDisk(disk, () => loadOwner()));
  assert.match(String(run.error), /Missing OWNER_SECRET_HEX/);
});

test("loadOwner asks for the owner role only", () => {
  const roles: string[][] = [];
  const disk = ownerOnlyDisk();
  const run = cleanEnv(() =>
    withDisk(disk, () =>
      loadOwner({
        secrets: (...r) => {
          roles.push(r);
          return { OWNER_SECRET_HEX: Buffer.alloc(32, 9).toString("hex") };
        },
      }),
    ),
  );
  assert.equal(run.error, undefined);
  assert.deepEqual(roles, [["owner"]]);
});

// ---------- amounts ----------

test("USDC amounts are parsed with 7 decimals and nothing else", () => {
  assert.equal(parseUsdc("5"), 50_000_000n);
  assert.equal(parseUsdc("0.1"), 1_000_000n);
  assert.equal(parseUsdc("2.5000001"), 25_000_001n);
  assert.equal(parseUsdc("0"), 0n);
  for (const bad of ["-1", "1.12345678", "1e3", "", "abc", "0x10", "1,5", ".5"]) assert.throws(() => parseUsdc(bad), /not an amount of USDC/, bad);
  assert.equal(formatUsdc(50_000_000n), "5 USDC");
  assert.equal(formatUsdc(1_000_000n), "0.1 USDC");
  assert.equal(formatUsdc(25_000_001n), "2.5000001 USDC");
});

test("address lists are checked and keep duplicates, so merchants can refuse them; none is the empty list", async () => {
  assert.deepEqual(parseAddressList(`${M1},${P1},${M1}`), [M1, P1, M1]);
  // From the command line to the check: a merchant typed twice is refused before signing.
  const { o, invokes } = owner();
  await assert.rejects(setMerchants(o, parseAddressList(`${M1},${M1}`, "merchant"), parseUsdc("0.2")), /listed twice/);
  assert.equal(invokes.length, 0);
  assert.deepEqual(parseAddressList("none"), []);
  assert.throws(() => parseAddressList(`${M1},GNOTANADDRESS`), /not a valid Stellar address/);
});

// ---------- writes, against a fake chain ----------

interface Call {
  method: string;
  args: unknown[];
  auth?: SmartAccountAuth;
}

function owner(params: { providers?: string[]; merchants?: string[]; daily_limit?: bigint; max_payment?: bigint; frozen?: boolean } = {}) {
  const p = { factory: FACTORY, token: TOKEN, providers: params.providers ?? [P1], commitment_key: new Uint8Array(32), daily_limit: params.daily_limit ?? 50_000_000n, max_refund_wait: 120, merchants: params.merchants ?? [M1], max_payment: params.max_payment ?? 1_000_000n };
  const invokes: Call[] = [];
  const sb = {
    async read(_c: string, method: string) {
      if (method === "params") return p;
      if (method === "frozen") return params.frozen ?? false;
      throw new Error(`no ${method}`);
    },
    async invoke(_c: string, method: string, args: xdr.ScVal[], auth?: SmartAccountAuth) {
      invokes.push({ method, args: args.map((a) => scValToNative(a)), auth });
      return { hash: "cd".repeat(32), ledger: 7, returnValue: undefined };
    },
    server: {} as OwnerActors["sb"]["server"],
  };
  const o: OwnerActors = {
    dep: { channelGuard: GUARD, pepeAccount: PEPE, agentRuleId: 1, ownerRuleId: 0, network: "testnet" } as Deployment,
    sb: sb as unknown as OwnerActors["sb"],
    owner: { account: PEPE, ruleId: 0, signer: { secretHex: "11".repeat(32), publicHex: "22".repeat(32), verifier: contract(3) } },
    feePayer: Keypair.random().publicKey(),
    dryRun: false,
  };
  return { o, invokes };
}

/** Every owner setter ends with (agent rule id, Pepe's account) and is signed by the owner rule. */
function assertOwnerCall(c: Call | undefined, method: string, head: unknown[], o: OwnerActors) {
  assert.equal(c?.method, method);
  assert.deepEqual(c?.args, [...head, 1, PEPE]);
  assert.equal(c?.auth, o.owner);
  assert.equal(c?.auth?.ruleId, 0);
}

test("approve appends the provider to the list and signs set_providers as the owner", async () => {
  const { o, invokes } = owner();
  const r = await approveProvider(o, P2);
  assert.equal(r.tx?.hash, "cd".repeat(32));
  assertOwnerCall(invokes[0], "set_providers", [[P1, P2]], o);
});

test("approve of a provider already approved sends nothing", async () => {
  const { o, invokes } = owner();
  const r = await approveProvider(o, P1);
  assert.equal(r.tx, undefined);
  assert.equal(invokes.length, 0);
});

test("approve refuses a 21st provider before signing", async () => {
  const { o, invokes } = owner({ providers: Array.from({ length: 20 }, () => Keypair.random().publicKey()) });
  await assert.rejects(approveProvider(o, P2), /at most 20 providers/);
  assert.equal(invokes.length, 0);
});

test("remove drops the provider, and refuses one that is not approved", async () => {
  const { o, invokes } = owner({ providers: [P1, P2] });
  await removeProvider(o, P1);
  assertOwnerCall(invokes[0], "set_providers", [[P2]], o);
  await assert.rejects(removeProvider(o, M1), /is not an approved provider/);
  assert.equal(invokes.length, 1);
});

test("limit sends set_daily_limit in base units, and refuses one under max_payment before signing", async () => {
  const { o, invokes } = owner({ max_payment: 1_000_000n });
  await setDailyLimit(o, parseUsdc("3"));
  assertOwnerCall(invokes[0], "set_daily_limit", [30_000_000n], o);
  await assert.rejects(setDailyLimit(o, parseUsdc("0.05")), /max_payment is 0\.1 USDC.*#4111/);
  await assert.rejects(setDailyLimit(o, 0n), /more than 0/);
  assert.equal(invokes.length, 1);
});

test("limit equal to the current one sends nothing", async () => {
  const { o, invokes } = owner();
  assert.equal((await setDailyLimit(o, 50_000_000n)).tx, undefined);
  assert.equal(invokes.length, 0);
});

test("provider-limit sends set_provider_limit(provider, amount), 0 removes it, and over the daily limit is refused", async () => {
  const { o, invokes } = owner();
  await setProviderLimit(o, P1, parseUsdc("1.5"));
  assertOwnerCall(invokes[0], "set_provider_limit", [P1, 15_000_000n], o);
  await setProviderLimit(o, P1, 0n);
  assertOwnerCall(invokes[1], "set_provider_limit", [P1, 0n], o);
  await assert.rejects(setProviderLimit(o, P1, parseUsdc("6")), /over the daily limit/);
  assert.equal(invokes.length, 2);
});

test("merchants sends set_merchants(list, max_payment) and refuses a max_payment over the daily limit", async () => {
  const { o, invokes } = owner();
  await setMerchants(o, [M1, P2], parseUsdc("0.2"));
  assertOwnerCall(invokes[0], "set_merchants", [[M1, P2], 2_000_000n], o);
  await assert.rejects(setMerchants(o, [M1], parseUsdc("6")), /over the daily limit.*#4111/);
  await assert.rejects(setMerchants(o, [M1, M1], 0n), /listed twice/);
  await assert.rejects(setMerchants(o, Array.from({ length: 21 }, () => Keypair.random().publicKey()), 0n), /at most 20 merchants/);
  assert.equal(invokes.length, 1);
});

test("terms set sends set_terms(factory, token, wait) and refuses bad terms before signing", async () => {
  const { o, invokes } = owner();
  await setTerms(o, FACTORY, TOKEN, 60);
  assertOwnerCall(invokes[0], "set_terms", [FACTORY, TOKEN, 60], o);
  await assert.rejects(setTerms(o, FACTORY, FACTORY, 60), /must differ/);
  await assert.rejects(setTerms(o, FACTORY, TOKEN, 0), /more than 0/);
  await assert.rejects(setTerms(o, P1, TOKEN, 60), /contracts/);
  assert.equal(invokes.length, 1);
});

test("keep-alive calls keep_alive(account, rule) with no signature from the owner", async () => {
  const { o, invokes } = owner();
  const r = await keepAlive(o);
  assert.equal(r.permissionless, true);
  assert.deepEqual(invokes, [{ method: "keep_alive", args: [PEPE, 1], auth: undefined }]);
});

test("freeze and unfreeze go through the owner rule; a dry run still simulates the call", async () => {
  const open = owner({ frozen: false });
  await setFrozen(open.o, true);
  assertOwnerCall(open.invokes[0], "set_frozen", [true], open.o);
  const frozen = owner({ frozen: true });
  frozen.o.dryRun = true;
  await setFrozen(frozen.o, false);
  assertOwnerCall(frozen.invokes[0], "set_frozen", [false], frozen.o);
  const noop = owner({ frozen: false });
  assert.equal((await setFrozen(noop.o, false)).tx, undefined);
  assert.equal(noop.invokes.length, 0);
});

// ---------- status ----------

test("status reads params, today's spend, the freeze, each provider's cap and the TTLs, and sends nothing", async () => {
  const { o, invokes } = owner({ providers: [P1, P2] });
  const reads: string[] = [];
  const base = o.sb.read;
  o.sb.read = async (c, method, ...args) => {
    reads.push(method);
    if (method === "spent_today") return 4_000_000n;
    if (method === "provider_limit") return scValToNative(args[2]!) === P1 ? 10_000_000n : undefined;
    if (method === "provider_spent_today") return scValToNative(args[2]!) === P1 ? 3_000_000n : 1_000_000n;
    return base(c, method, ...args);
  };
  const ledgerKeys: string[] = [];
  o.sb.server = {
    async getLatestLedger() {
      return { id: "x", sequence: 1_000, protocolVersion: 23 };
    },
    async getLedgerEntries(...keys: xdr.LedgerKey[]) {
      const k = keys[0]!;
      ledgerKeys.push(k.type);
      // Only the params entry exists here, live for 17,280 more ledgers (one day at 5 s).
      if (k.type === "contractData" && k.contractData.key.type === "scvVec") {
        const head = k.contractData.key.vec?.[0];
        const name = head?.type === "scvSymbol" ? head.sym.toString() : "";
        return { entries: name === "Params" ? [{ liveUntilLedgerSeq: 18_280 }] : [], latestLedger: 1_000 };
      }
      return { entries: [], latestLedger: 1_000 };
    },
  } as unknown as Pick<rpc.Server, "getLedgerEntries" | "getLatestLedger">;
  const s = await readStatus(o);
  assert.equal(invokes.length, 0);
  assert.equal(s.spentToday, 4_000_000n);
  assert.equal(s.frozen, false);
  assert.deepEqual(s.providers, [
    { address: P1, limit: 10_000_000n, spentToday: 3_000_000n },
    { address: P2, limit: undefined, spentToday: 1_000_000n },
  ]);
  assert.equal(s.feePayer.funded, false);
  assert.deepEqual(
    s.ttl.map((t) => [t.what, t.liveUntil]),
    [
      ["channel-guard instance", undefined],
      ["the rule's params", 18_280],
      ["the rule's day counter", undefined],
      ["the freeze flag", undefined],
    ],
  );
  assert.ok(reads.includes("params") && reads.includes("spent_today") && reads.includes("frozen"));
  // Four guard entries and the fee payer's account; no wasm lookup without an instance.
  assert.deepEqual(ledgerKeys.sort(), ["account", "contractData", "contractData", "contractData", "contractData"]);
});

/** Channels of Pepe as the RPC shows them. `null`: approved, and never opened. An Error: the RPC does not answer for it. */
function money(channels: Record<string, { balance: bigint; closeAt?: number; code?: string; to?: string } | null | Error>, over: { events?: Error; balance?: Error } = {}): MoneyReader {
  const CODE = "ab".repeat(32);
  const sb = {
    async read(c: string, method: string) {
      if (c === TOKEN) {
        if (over.balance) throw over.balance;
        return 12_500_000n;
      }
      const ch = channels[c] as { balance: bigint };
      return method === "balance" ? ch.balance : 50_000_000n;
    },
    server: {
      async getHealth() {
        if (over.events) throw over.events;
        return { oldestLedger: 2_270, latestLedger: 123_240 };
      },
      async getEvents() {
        const events = Object.keys(channels).map((c) => ({ value: xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("channel"), val: new Address(c).toScVal() })]) }));
        return { events, cursor: `${123_240n << 32n}-0`, latestLedger: 123_240 };
      },
      async getContractData(c: string) {
        const ch = channels[c];
        if (ch instanceof Error) throw ch;
        if (!ch) throw Object.assign(new Error("not found"), { code: 404 });
        const entry = (k: string, val: xdr.ScVal) => ({ key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(k)]), val });
        const storage = [entry("To", new Address(ch.to ?? P1).toScVal()), ...(ch.closeAt === undefined ? [] : [entry("CloseEffectiveAtLedger", xdr.ScVal.scvU32(ch.closeAt))])];
        const executable = { type: "contractExecutableWasm", wasmHash: { value: Buffer.from(ch.code ?? CODE, "hex") } };
        return { val: { type: "contractData", contractData: { val: { type: "scvContractInstance", instance: { executable, storage } } } } };
      },
    },
  };
  return { dep: { channelGuard: GUARD, pepeAccount: PEPE, usdc: TOKEN, channelWasmHash: CODE } as Deployment, sb: sb as unknown as MoneyReader["sb"] };
}

test("status shows Pepe's balance and only the channels that hold money: open, closing, emptied and never opened", async () => {
  const [open, closing, emptied, never] = [contract(41), contract(42), contract(43), contract(44)];
  const o = money({ [never]: null, [open]: { balance: 4_000_000n }, [emptied]: { balance: 0n, closeAt: 9 }, [closing]: { balance: 1_000_000n, closeAt: 130_000, to: P2 } });
  assert.deepEqual(await moneyLines(o, 123_240), [
    "balance:       1.25 USDC in Pepe's account",
    "channels:      2 with money, 0.5 USDC inside",
    `  ${open}  0.4 USDC inside, provider ${P1}, open`,
    `  ${closing}  0.1 USDC inside, provider ${P2}, closing, refund from ledger 130000`,
    "  2 more hold nothing or were never opened. Events go back to ledger 2280 (about 7.0 days): older channels are not listed",
  ]);
});

test("status never calls a channel empty when the RPC did not answer for it, and does not trust one with other code", async () => {
  const [silent, foreign] = [contract(45), contract(46)];
  const o = money({ [silent]: new Error("fetch failed"), [foreign]: { balance: 9_000_000n, code: "cd".repeat(32) } });
  const lines = await moneyLines(o, 123_240);
  assert.equal(lines[1], "channels:      0 with money, 0 USDC inside");
  assert.ok(lines.includes(`  ${silent}  not read: it may hold money, try again`), lines.join("\n"));
  assert.ok(lines.includes(`  ${foreign}  does not run this deployment's channel code: not counted`), lines.join("\n"));
  assert.match(lines.at(-1)!, /^ {2}0 more hold nothing/);
});

test("status keeps its other lines when the events or the balance cannot be read", async () => {
  assert.deepEqual(await moneyLines(money({}, { events: new Error("fetch failed\nmore") }), 123_240), ["balance:       1.25 USDC in Pepe's account", "channels:      not read (fetch failed)"]);
  const lines = await moneyLines(money({}, { balance: new Error("busy") }), 123_240);
  assert.equal(lines[0], "balance:       not read (busy)");
  assert.equal(lines[1], "channels:      0 with money, 0 USDC inside");
});

test("a dry-run Soroban client simulates with a fee payer that has no account yet; a sending one refuses", async () => {
  const dep = { networkPassphrase: Networks.TESTNET, rpcUrl: "https://rpc.invalid" } as Deployment;
  const server = {
    getLedgerEntries: async () => ({ entries: [], latestLedger: 1 }),
    simulateTransaction: async () => ({ _parsed: true, id: "1", latestLedger: 1, events: [], result: { auth: [], retval: xdr.ScVal.scvU32(5) } }),
  } as unknown as rpc.Server;
  const dry = new Soroban(dep, Keypair.random(), true, { server, simulateUnfunded: true });
  assert.equal(await dry.read(GUARD, "anything", new Address(PEPE).toScVal()), 5);
  const sending = new Soroban(dep, Keypair.random(), false, { server, simulateUnfunded: true });
  await assert.rejects(sending.read(GUARD, "anything"), /Account not found/);
});

// ---------- the CLI entry points, as separate processes, with only the owner's file ----------

const ROOT = join(import.meta.dirname, "..");

/** A JSON-RPC Soroban server on 127.0.0.1 that knows no account and no contract. Logs each method. */
async function emptyRpc(): Promise<{ url: string; methods: string[]; close: () => Promise<void> }> {
  const methods: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { id, method } = JSON.parse(body) as { id: number; method: string };
      methods.push(method);
      const result =
        method === "getLedgerEntries"
          ? { entries: [], latestLedger: 1000 }
          : method === "getLatestLedger"
            ? { id: "x", sequence: 1000, protocolVersion: 23 }
            : method === "simulateTransaction"
              ? { id: "1", latestLedger: 1000, error: "fake rpc: no such contract" }
              : undefined;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(result === undefined ? { jsonrpc: "2.0", id, error: { code: -32601, message: `fake rpc: no ${method}` } } : { jsonrpc: "2.0", id, result }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, methods, close: () => new Promise((r) => server.close(() => r())) };
}

/**
 * Runs `node --import tsx <script> ...args` with a network whose only files are its deployment and
 * the owner's secrets (see test/owner-only-disk.ts), and no key in the environment.
 */
async function runOwnerOnly(script: string, args: string[], rpcUrl: string) {
  const net = "ownerclitest";
  const seed = Buffer.alloc(32, 9);
  const disk = ownerOnlyDisk(seed);
  const dep = { ...JSON.parse(disk["deployments/testnet.json"]!), rpcUrl };
  const dir = mkdtempSync(join(tmpdir(), "owner-only-"));
  const log = join(dir, "reads.log");
  writeFileSync(log, "");
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/SECRET|LEASH_NETWORK|OWNER_ONLY_DISK/.test(k)) env[k] = v;
  env.LEASH_NETWORK = net;
  env.LEASH_DATA_DIR = dir;
  env.OWNER_ONLY_DISK = JSON.stringify({ log, files: { [`deployments/${net}.json`]: JSON.stringify(dep), [`.env.${net}.owner`]: `OWNER_SECRET_HEX=${seed.toString("hex")}\n` } });
  const r = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, ["--import", "tsx", "--import", join(ROOT, "test", "owner-only-disk.ts"), join(ROOT, script), ...args], { cwd: ROOT, env, timeout: 60_000 }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
  });
  const reads = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => l.slice(l.lastIndexOf("/") + 1));
  rmSync(dir, { recursive: true, force: true });
  return { ...r, reads: [...new Set(reads)], ownerG: Keypair.fromRawEd25519Seed(seed).publicKey() };
}

const ENTRY_POINTS: [string, string[]][] = [
  ["src/owner/freeze-cli.ts", ["on"]],
  ["src/owner/freeze-cli.ts", ["off"]],
  ["src/owner/approve-provider.ts", [P2]],
  ["src/owner/owner-cli.ts", ["limit", "3"]],
  ["src/owner/owner-cli.ts", ["keep-alive"]],
  ["src/owner/rescue-cli.ts", ["--yes"]],
];

for (const [script, args] of ENTRY_POINTS) {
  test(`${script} ${args[0]}: with only the owner's file it reads no other key, and an unfunded fee payer gets the friendbot command before any call`, async () => {
    const rpc = await emptyRpc();
    try {
      const r = await runOwnerOnly(script, args, rpc.url);
      assert.equal(r.code, 1, r.stdout + r.stderr);
      assert.match(r.stderr, new RegExp(`friendbot\\.stellar\\.org/\\?addr=${r.ownerG}`));
      assert.match(r.stderr, /FEE_PAYER_SECRET \(in \.env\.ownerclitest\.owner/);
      assert.doesNotMatch(r.stderr, /Account not found/);
      // Only the deployment and the owner's file: never .env.<net>, .vouchers or .provider.
      assert.deepEqual(r.reads.sort(), [".env.ownerclitest.owner", "ownerclitest.json"]);
      // It asked whether the fee payer exists, and nothing was simulated or sent.
      assert.ok(rpc.methods.includes("getLedgerEntries"), rpc.methods.join());
      assert.ok(!rpc.methods.some((m) => m === "simulateTransaction" || m === "sendTransaction"), rpc.methods.join());
    } finally {
      await rpc.close();
    }
  });
}

test("owner-cli status (read-only) with only the owner's file reads no other key and sends nothing", async () => {
  const rpc = await emptyRpc();
  try {
    const r = await runOwnerOnly("src/owner/owner-cli.ts", ["status"], rpc.url);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    // The fake RPC knows no contract, so status fails; what matters is what it read and sent.
    assert.match(r.stderr, /^owner status: /);
    assert.deepEqual(r.reads.sort(), [".env.ownerclitest.owner", "ownerclitest.json"]);
    assert.ok(!rpc.methods.includes("sendTransaction"), rpc.methods.join() + r.stderr);
  } finally {
    await rpc.close();
  }
});

test("owner-cli help says `pnpm run owner`, never a bare `pnpm owner`", async () => {
  const r = await runOwnerOnly("src/owner/owner-cli.ts", ["help"], "http://127.0.0.1:1");
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^pnpm run owner <command> \[--dry-run\]/);
  assert.doesNotMatch(r.stdout.replace(/not `pnpm owner`/g, ""), /pnpm owner/);
});

test("owner commands refuse a mistyped --dry-run and extra arguments before reading any key", async () => {
  const cli = "src/owner/owner-cli.ts";
  const runs: [string, string[]][] = [
    [cli, ["limit", "4", "--dryrun"]],
    [cli, ["freeze", "--dry_run"]],
    [cli, ["freeze", "now"]],
    [cli, ["remove", P1, P2]],
    [cli, ["provider-limit", P1, "1", "2"]],
    ["src/owner/freeze-cli.ts", ["off", "--dryrun"]],
    ["src/owner/freeze-cli.ts", ["on", "please"]],
    ["src/owner/approve-provider.ts", [P1, "--dry-run"]],
    ["src/owner/approve-provider.ts", ["--dry-run"]],
  ];
  for (const r of await Promise.all(runs.map(async ([file, args]) => ({ args, ...(await runOwnerOnly(file, args, "http://127.0.0.1:1")) })))) {
    assert.equal(r.code, 2, `${r.args.join(" ")}: ${r.stdout}${r.stderr}`);
    assert.ok(!r.reads.some((x: string) => x.includes(".env")), `${r.args.join(" ")} read ${r.reads.join()}`);
  }
});

test("deploy-testnet.sh gives the owner a funded fee payer before it runs approve-provider", () => {
  const sh = readFileSync(join(ROOT, "scripts", "deploy-testnet.sh"), "utf8");
  const funded = sh.indexOf("OWNER_FEES=$(identity $ID-owner-fees)");
  const written = sh.indexOf("FEE_PAYER_SECRET=$(stellar keys show $ID-owner-fees)");
  const approve = sh.indexOf("$PNPM -s approve-provider");
  assert.ok(funded > 0 && written > funded && approve > written, `${funded} ${written} ${approve}`);
  // It goes into the owner's file, and not into Pepe's.
  const ownerFile = sh.slice(sh.indexOf("cat > .env.testnet.owner"), sh.indexOf("cat > .env.testnet.provider"));
  assert.match(ownerFile, /FEE_PAYER_SECRET=/);
  assert.doesNotMatch(sh.slice(sh.indexOf("cat > .env.testnet <<"), sh.indexOf("cat > .env.testnet.vouchers")), /-owner-fees/);
});

test("deploy-testnet.sh: identities take LEASH_ID_PREFIX (default lom), checked before the first one is made", () => {
  const sh = readFileSync(join(ROOT, "scripts", "deploy-testnet.sh"), "utf8");
  const prefix = sh.indexOf("ID=$" + "{LEASH_ID_PREFIX:-lom}");
  const checked = sh.indexOf('[[ "$ID" =~ ^[a-z0-9][a-z0-9_-]{0,31}$ ]]');
  const exported = sh.indexOf("export LEASH_ID_PREFIX=$ID");
  const firstId = sh.indexOf("identity $ID-deployer");
  assert.ok(prefix > 0 && checked > prefix && exported > checked && firstId > exported, `${prefix} ${checked} ${exported} ${firstId}`);
  // No identity name is fixed outside comments, so two prefixes never share a key.
  const code = sh.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  assert.doesNotMatch(code, /\blom-(deployer|submitter|provider|funder|owner-fees|merchant)\b/);
  // approve-provider.ts names the second provider with the same prefix.
  assert.match(readFileSync(join(ROOT, "src", "owner", "approve-provider.ts"), "utf8"), /`\$\{process\.env\.LEASH_ID_PREFIX \|\| "lom"\}-provider-2`/);
});

test("deploy-testnet.sh approves a new merchant by default; MERCHANTS=none turns it off; an explicit list wins", () => {
  const sh = readFileSync(join(ROOT, "scripts", "deploy-testnet.sh"), "utf8");
  // The plan is decided (and checked) before the first transaction.
  const planned = sh.indexOf("node --import tsx scripts/merchant-plan.ts");
  const checked = sh.indexOf('usdc_line "$m" ||');
  const firstTx = sh.indexOf("identity $ID-deployer");
  // The merchant gets an account and a USDC trustline before Pepe's account is deployed with it.
  const created = sh.indexOf("MERCHANTS=$(identity $ID-merchant)");
  const trusted = sh.indexOf('for k in $TRUSTERS; do trustline "$k"; done');
  const deployed = sh.indexOf('\\"merchants\\":$MERCHANTS_JSON');
  assert.ok(planned > 0 && checked > planned && firstTx > checked, `${planned} ${checked} ${firstTx}`);
  assert.ok(created > firstTx && trusted > created && deployed > trusted, `${created} ${trusted} ${deployed}`);
  assert.match(sh, /TRUSTERS="\$TRUSTERS \$ID-merchant"/);
  assert.match(sh, /DAILY_LIMIT="\$DAILY_LIMIT" node --import tsx scripts\/merchant-plan\.ts \|\| echo FAIL/);
  // Both land in the deployment file.
  assert.match(sh, /"merchants": \$MERCHANTS_JSON,\n {2}"maxPayment": "\$MAX_PAYMENT"/);
});

test("merchant-plan.ts: the default merchant, none, explicit lists, and settings channel-guard would refuse", async () => {
  const { merchantPlan } = await import("../scripts/merchant-plan.ts");
  const G = Keypair.random().publicKey();
  const C = StrKey.encodeContract(Buffer.alloc(32, 7));
  const plan = (env: Record<string, string>) => {
    const p = merchantPlan(env);
    return [p.newMerchant, p.maxPayment, p.merchants.join(",")];
  };
  // Unset, empty or only spaces: a new merchant with max_payment 0.1 USDC.
  assert.deepEqual(plan({}), [true, 1_000_000n, ""]);
  assert.deepEqual(plan({ MERCHANTS: " " }), [true, 1_000_000n, ""]);
  // A daily limit under 0.1 USDC caps the default (channel-guard refuses max_payment > daily_limit).
  assert.deepEqual(plan({ DAILY_LIMIT: "500000" }), [true, 500_000n, ""]);
  // none, in any case and with spaces, turns it off; so does MAX_PAYMENT=0 with MERCHANTS unset.
  for (const off of ["none", "NONE", " None "]) assert.deepEqual(plan({ MERCHANTS: off }), [false, 0n, ""]);
  assert.deepEqual(plan({ MAX_PAYMENT: "0" }), [false, 0n, ""]);
  // An explicit list wins, trimmed; MAX_PAYMENT still defaults to 0.1 USDC, or is taken as given.
  assert.deepEqual(plan({ MERCHANTS: ` ${G} , ${C} ` }), [false, 1_000_000n, `${G},${C}`]);
  assert.deepEqual(plan({ MERCHANTS: G, MAX_PAYMENT: "2000000" }), [false, 2_000_000n, G]);
  // Refused before anything is sent.
  assert.throws(() => merchantPlan({ MERCHANTS: "GABC" }), /not a valid Stellar address/);
  assert.throws(() => merchantPlan({ MERCHANTS: G.toLowerCase() }), /not a valid Stellar address/);
  assert.throws(() => merchantPlan({ MERCHANTS: `${G},${G}` }), /twice/);
  assert.throws(() => merchantPlan({ MERCHANTS: Array.from({ length: 21 }, () => Keypair.random().publicKey()).join(",") }), /at most 20/);
  assert.throws(() => merchantPlan({ MERCHANTS: G, MAX_PAYMENT: "0" }), /could never be paid/);
  assert.throws(() => merchantPlan({ DAILY_LIMIT: "500000", MAX_PAYMENT: "1000000" }), /over DAILY_LIMIT/);
  assert.throws(() => merchantPlan({ MAX_PAYMENT: "0.1" }), /whole number/);
  assert.throws(() => merchantPlan({ DAILY_LIMIT: "0" }), /DAILY_LIMIT/);
});
