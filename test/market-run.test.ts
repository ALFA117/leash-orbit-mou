/**
 * The market-price run (docs/evidence/market-run), offline: the saved log adds up, and the saved close
 * transaction cashes exactly what the log says was paid. No network at test time.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../src/lib/config.ts";
import { estimateTokens } from "../src/lib/llm.ts";
import { CHANNEL_GUARD_V6_WASM, type RawEvidence, verifyClose } from "../scripts/verify-close-lib.ts";

const dir = join(ROOT, "docs/evidence/market-run");
const read = <T>(file: string) => JSON.parse(readFileSync(join(dir, file), "utf8")) as T;
interface Tx {
  hash: string;
  successful: boolean;
  feeCharged: number;
}
const run = read<{
  deployment: { channelGuard: string };
  gateway: { answers: number; tokens: number; vouchers: number };
  failures: { error: string }[];
  openTx: string;
  closeTx: string;
  channel: { channel: string; paid: string; deposited: string };
  transactions: { open: Tx; close: Tx; others: Tx[] };
  summary: { answers: number; tokens: number; vouchers: number; cashed: number; transactions: number; fees: number };
  answers: { question: string; text: string; tokens: number; vouchers: number; paid: number; settled: number }[];
}>("run.json");
const PRICE = 20;
const sum = (l: number[]) => l.reduce((a, b) => a + b, 0);

test("market run: every whole answer was paid at 20 base units per token of its text, and the totals add up", () => {
  for (const a of run.answers) {
    assert.equal(a.tokens, estimateTokens(a.text), a.question);
    assert.equal(a.paid, a.tokens * PRICE, a.question);
  }
  const { summary, transactions } = run;
  assert.equal(summary.answers, run.answers.length);
  assert.equal(summary.tokens, sum(run.answers.map((a) => a.tokens)));
  assert.equal(summary.vouchers, sum(run.answers.map((a) => a.vouchers)));
  // Answers that broke off were paid for the part that arrived: the error says how much.
  const partly = sum(run.failures.map((f) => Math.round(Number(/\(([\d.]+) USDC was already paid/.exec(f.error)?.[1] ?? 0) * 1e7)));
  assert.equal(summary.cashed, sum(run.answers.map((a) => a.paid + a.settled)) + partly);
  assert.equal(summary.cashed, run.gateway.tokens * PRICE);
  const all = [transactions.open, transactions.close, ...transactions.others];
  assert.equal(summary.transactions, all.length);
  assert.equal(summary.fees, sum(all.map((t) => t.feeCharged)));
});

test("market run: the saved close cashes the log's total, and every verify-close check passes", () => {
  const ev = read<RawEvidence>("close.json");
  const r = verifyClose(ev, { pricePerToken: BigInt(PRICE), channelGuard: run.deployment.channelGuard, guardWasm: CHANNEL_GUARD_V6_WASM });
  assert.deepEqual(r.checks.filter((c) => !c.ok), []);
  assert.equal(ev.close.hash, run.closeTx);
  assert.equal(ev.open?.hash, run.openTx);
  assert.equal(r.facts.channel, run.channel.channel);
  assert.equal(r.facts.amount, BigInt(run.summary.cashed));
  assert.equal(r.facts.deposit, BigInt(run.channel.deposited));
});
