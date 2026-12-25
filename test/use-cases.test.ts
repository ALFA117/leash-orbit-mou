// The parts of scripts/use-cases.ts that need no network: how it reads the commands' output,
// which cases it runs, and that it never runs on the project's live deployments.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "../src/lib/config.ts";
import { SorobanError } from "../src/lib/soroban.ts";
import { CASES, during, hashesIn, leftovers, mustRefuse, parseAgent, parseOnly, refusalIn, refuseLive, roomForAnswer, rotateKey, settle, usdc, type Run } from "../scripts/use-cases.ts";

const H1 = "0f7eda4299534b3ed6831b67dbe0d4c3ca5ef0502497d1485a7c07a93760f075";
const H2 = "33385325c4d2c905c52a4174cf5dcdf7a28e0cca3abf56512975c24023768e3d";
const CH = "CAQQFO6UO5DCLZLPLBU2PKTY37SNUBOU377AFAH5DIEMBB5ERYLJ7K23";

test("the script refuses the live v6 deployments, whatever file names them", () => {
  for (const f of ["testnet.json", "public-pepe.json"]) {
    const { channelGuard, pepeAccount } = JSON.parse(readFileSync(join(ROOT, "deployments", f), "utf8")) as { channelGuard: string; pepeAccount: string };
    // Each of the two is enough on its own.
    assert.match(refuseLive({ network: "testnet", channelGuard, pepeAccount: "C1" }) ?? "", /live deployment/, `${f}: the guard`);
    assert.match(refuseLive({ network: "testnet", channelGuard: "C1", pepeAccount }) ?? "", /live deployment/, `${f}: the account`);
  }
  assert.match(refuseLive({ network: "mainnet", channelGuard: "C1", pepeAccount: "C2" }) ?? "", /testnet only/);
  assert.equal(refuseLive({ network: "testnet", channelGuard: "C1", pepeAccount: "C2" }), undefined);
});

test("hashes are read once each, and a voucher signature is not a hash", () => {
  assert.deepEqual(hashesIn(`froze Pepe: ${H1} (ledger 5)\n  https://stellar.expert/explorer/testnet/tx/${H1}\n${H2}`), [H1, H2]);
  assert.deepEqual(hashesIn(`voucher signature: ${H1}${H2}`), []);
  assert.deepEqual(hashesIn("nothing to do: Pepe is not frozen"), []);
});

test("a refusal is read from an owner command, the agent and the gateway", () => {
  assert.equal(refusalIn("agent: refused: channel-guard #4114 Frozen\n(VERBOSE=1 shows the full error)"), "channel-guard #4114 Frozen");
  assert.equal(refusalIn("Pepe's leash refused to pay: channel-guard #4112 ProviderBudgetExceeded"), "channel-guard #4112 ProviderBudgetExceeded");
  assert.equal(refusalIn("refused by pepe-account #4200 AgentIsOwner"), "pepe-account #4200 AgentIsOwner");
  assert.equal(refusalIn("agent: provider: channel is closing"), undefined);
});

test("the agent's output gives the answer's cost and the transactions it made", () => {
  const paid = (n: string) => `\n· 99 tokens, 79 vouchers signed off-chain (avg 0.79 ms), paid ${n} USDC in 1.7 s, 0 on-chain txs for this answer. model: Qwen`;
  assert.deepEqual(parseAgent(`· channel ${CH} open, tx ${H1}\ntext${paid("0.0099")}`), { tokens: 99, vouchers: 79, paidUsdc: 0.0099, channel: CH, openTx: H1 });
  assert.deepEqual(parseAgent(`· topped the channel up with 0.025 USDC (checked by channel-guard), tx ${H2}\ntext${paid("0.0099")}`), { tokens: 99, vouchers: 79, paidUsdc: 0.0099, topUpTx: H2 });
  assert.equal(parseAgent("agent: refused: channel-guard #4105 BudgetExceeded"), undefined);
});

test("--only takes known case numbers and nothing else", () => {
  const known = CASES.map((c) => c.id);
  assert.equal(parseOnly(undefined, known), undefined);
  assert.deepEqual(parseOnly("2, 3,17", known), new Set([2, 3, 17]));
  for (const bad of ["", "2,", "21", "two", "2-4"]) assert.throws(() => parseOnly(bad, known), /the cases are/);
});

test("the 20 cases are numbered 1 to 20, each once", () => {
  assert.deepEqual(CASES.map((c) => c.id).sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 1));
});

test("a case fails if Horizon does not say each of its transactions succeeded", () => {
  const run: Run = { id: 2, title: "t", expected: "e", result: "passed", observed: "ok", refusals: [], txs: [{ label: "a", hash: H1, successful: true }] };
  assert.equal(settle(run).result, "passed");
  for (const successful of [false, undefined]) {
    const r = settle({ ...run, txs: [...run.txs, { label: "b", hash: H2, successful }] });
    assert.equal(r.result, "failed");
    assert.match(r.observed, new RegExp(H2));
  }
  assert.equal(settle({ ...run, txs: [] }).result, "passed");
});

test("amounts print the way the owner commands read them", () => {
  assert.equal(usdc(250_000n), "0.025");
  assert.equal(usdc(1n), "0.0000001");
});

test("a payment that goes through, or is refused for another reason, fails the case", async () => {
  const said: string[] = [];
  const c = { a: { dep: { channelGuard: CH } }, refused: (x: string) => void said.push(x) };
  const refuse = (code: number) => () => Promise.reject(new SorobanError("refused", undefined, [{ contract: CH, code }]));
  await assert.rejects(mustRefuse(c, "over the limit", 4105, async () => "paid"), /it went through/);
  await assert.rejects(mustRefuse(c, "over the limit", 4105, refuse(4114)), /expected channel-guard #4105, got channel-guard #4114/);
  assert.deepEqual(said, []);
  await mustRefuse(c, "over the limit", 4105, refuse(4105));
  assert.deepEqual(said, ["over the limit: channel-guard #4105 BudgetExceeded"]);
});

test("the second answer needs a channel with room for it", () => {
  assert.equal(roomForAnswer(undefined), false);
  assert.equal(roomForAnswer({ deposited: 250_000n, signed: "150001" }), false);
  assert.equal(roomForAnswer({ deposited: 250_000n, signed: "150000" }), true);
});

test("a setting is put back when the case fails, and the first failure is the one reported", async () => {
  const did: string[] = [];
  const step = (name: string, fails = false) => async () => {
    did.push(name);
    if (fails) throw new Error(`${name} failed`);
  };
  await during(step("set"), step("body"), step("back"));
  await assert.rejects(during(step("set"), step("body", true), step("back", true)), /body failed/);
  await assert.rejects(during(step("set", true), step("body"), step("back")), /set failed/);
  await assert.rejects(during(step("set"), step("body"), step("back", true)), /back failed/);
  assert.deepEqual(did, ["set", "body", "back", "set", "body", "back", "set", "back", "set", "body", "back"]);
});

/** Runs `code` in a process of its own and sends it `signal` once it prints "now". */
function signalled(signal: NodeJS.Signals, code: string): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const head = `import { catchSignals, during } from "./scripts/use-cases.ts"; const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const say = (x) => console.log(x); catchSignals();`;
    const p = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", head + code], { cwd: ROOT, timeout: 20_000, killSignal: "SIGKILL" });
    let out = "";
    let err = "";
    let sent = false;
    p.stdout.on("data", (d) => {
      out += d;
      if (sent || !out.includes("now\n")) return;
      sent = true;
      p.kill(signal);
    });
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (c) => resolve({ code: c, out: out + (c === 7 ? "" : err) }));
  });
}
const REPORT = `.catch((e) => { say(e.message); process.exit(7); });`;

test("Ctrl-C or kill during a case puts the setting back before the script exits", async () => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const r = await signalled(signal, `await during(async () => say("set"), async () => { say("now"); await sleep(60000); }, async () => { await sleep(100); say("back"); })${REPORT}`);
    assert.deepEqual(r, { code: 7, out: `set\nnow\nback\nstopped by ${signal}\n` });
  }
});

test("Ctrl-C while a setting is being changed lets the change finish, skips the case and puts it back", async () => {
  const r = await signalled("SIGINT", `await during(async () => { say("now"); await sleep(300); say("set"); }, async () => say("body"), async () => say("back"))${REPORT}`);
  assert.deepEqual(r, { code: 7, out: "now\nset\nback\nstopped by SIGINT\n" });
});

test("a new voucher key is on disk before it is pinned, and installed only if it was", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "rotate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, ".env.testnet.vouchers");
  const [OLD, NEW, PUB] = ["1", "2", "3"].map((x) => x.repeat(64)) as [string, string, string];
  const secrets = () => Object.fromEntries(readdirSync(dir).map((n) => [n.replace(/\d{10,}$/, "T"), readFileSync(join(dir, n), "utf8").match(/HEX=(.*)/)?.[1]]));
  const before = { ".env.testnet.vouchers": OLD, ".env.testnet.vouchers.next-T": NEW };
  let chain = "";
  const seen: unknown[] = [];
  const rotate = (pin: () => Promise<void>, between = async () => {}) => rotateKey({ file, secretHex: NEW, publicHex: PUB, pin, between, pinned: async () => chain });
  const pin = async () => {
    seen.push(secrets());
    chain = PUB;
  };

  writeFileSync(file, `# kept\nCOMMITMENT_SECRET_HEX=${OLD}\n`, { mode: 0o600 });
  await assert.rejects(rotate(async () => { throw new Error("the owner's call failed"); }), /the owner's call failed/);
  assert.deepEqual(secrets(), before, "not pinned: Pepe keeps its key, and the new one is not lost");

  for (const n of readdirSync(dir)) if (n.includes(".next-")) rmSync(join(dir, n));
  await assert.rejects(rotate(pin, async () => { seen.push(secrets()); throw new Error("stopped"); }), /stopped/);
  assert.deepEqual(seen, [before, before]);
  assert.deepEqual(secrets(), { ".env.testnet.vouchers": NEW, ".env.testnet.vouchers.prev-T": OLD }, "pinned: installed although the check in between failed");
  assert.match(readFileSync(file, "utf8"), /^# kept$/m);
  assert.equal(statSync(file).mode & 0o777, 0o600);

  writeFileSync(file, "nothing here\n");
  await assert.rejects(rotate(pin), /no COMMITMENT_SECRET_HEX line/);
  assert.equal(seen.length, 2, "nothing is pinned when the new key cannot be saved");
});

test("a run says what an earlier one left changed", () => {
  const dep = { dailyLimit: "50000000", merchants: ["GM"], provider: "GA", provider2: "GB" };
  const params = { factory: "C", token: "C", providers: ["GA", "GB"], commitment_key: new Uint8Array(32), daily_limit: 50_000_000n, max_refund_wait: 120, merchants: ["GM"], max_payment: 1n };
  const providers = [{ address: "GA", spentToday: 0n }];
  assert.deepEqual(leftovers({ frozen: false, params, providers }, dep), []);
  const all = leftovers({ frozen: true, params: { ...params, daily_limit: 21_200_000n, merchants: ["GM", "GA"], providers: ["GA", "GB", "GC"] }, providers: [{ ...providers[0]!, limit: 5n }] }, dep);
  assert.equal(all.length, 5);
  for (const [i, x] of [/frozen/, /2\.12 USDC, .* says 5/, /merchants/, /GC is approved/, /GA has its own cap of 0\.0000005/].entries()) assert.match(all[i]!, x);
});
