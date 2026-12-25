// The parts of scripts/use-cases.ts that need no network: how it reads the commands' output,
// which cases it runs, and that it never runs on the project's live deployments.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../src/lib/config.ts";
import { CASES, hashesIn, LIVE_CONTRACTS, parseAgent, parseOnly, refusalIn, refuseLive, settle, usdc, type Run } from "../scripts/use-cases.ts";

const H1 = "0f7eda4299534b3ed6831b67dbe0d4c3ca5ef0502497d1485a7c07a93760f075";
const H2 = "33385325c4d2c905c52a4174cf5dcdf7a28e0cca3abf56512975c24023768e3d";
const CH = "CAQQFO6UO5DCLZLPLBU2PKTY37SNUBOU377AFAH5DIEMBB5ERYLJ7K23";

test("the script refuses the live v6 deployments, whatever file names them", () => {
  for (const f of ["testnet.json", "public-pepe.json"]) {
    const dep = JSON.parse(readFileSync(join(ROOT, "deployments", f), "utf8")) as Record<string, string>;
    // public-pepe.json calls the account by another name in some versions: any live id is enough.
    const ids = Object.values(dep).filter((v) => LIVE_CONTRACTS.includes(v));
    assert.ok(ids.length > 0, `${f} names no contract in LIVE_CONTRACTS: update the list`);
    for (const id of ids) assert.match(refuseLive({ network: "testnet", channelGuard: id, pepeAccount: "C1" }) ?? "", /live deployment/);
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
