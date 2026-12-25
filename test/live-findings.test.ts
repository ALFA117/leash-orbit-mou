/** One test for each problem the runs on testnet found (docs/evidence/testing/live.md) that needs no network to show. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { scValToNative, type xdr } from "@stellar/stellar-sdk";
import { ATTACK_MAX_TOKENS, ATTACK_PROMPT, ATTACKS, answerNeeds, withLiveRules } from "../src/demo/attacks.ts";
import type { AddressInfo } from "node:net";
import { runAgent } from "../src/agent/agent-run.ts";
import { createGateway, payWithPepe } from "../src/gateway/gateway.ts";
import type { Llm } from "../src/lib/llm.ts";
import { reclaimAll } from "../src/agent/reclaim-all.ts";
import type { Actors } from "../src/lib/actors.ts";
import { SorobanError } from "../src/lib/soroban.ts";
import { closeAll, sleep, world } from "./protocol-harness.ts";

after(closeAll);
const byId = (id: string) => ATTACKS.find((x) => x.id === id)!;

test("the stop-paying attack runs against the real provider: it proves its key, gets the credit window and is cut off", async () => {
  const w = world({ options: { voucherMs: 300 } });
  const srv = w.provider();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(5_000_000n, undefined, () => {}, answerNeeds(pepe, ATTACK_PROMPT, ATTACK_MAX_TOKENS));
  const r = await byId("stop-paying").run(pepe.a as Actors, { channel: c.channel, providerUrl: srv.url });
  assert.equal(r.blocked, true, r.detail);
  assert.match(r.detail, /Pepe got 32 unpaid tokens/);
});


test("the over-budget attack asks for more than the limit on-chain, and cannot send", async () => {
  const w = world();
  const a = w.pepe().a as Actors;
  const read = async () => ({ factory: "", token: "", providers: [], commitment_key: new Uint8Array(32), daily_limit: 120_000_000n, max_refund_wait: 120, merchants: ["GM"], max_payment: 7n });
  a.dep = await withLiveRules({ dep: { ...a.dep, dailyLimit: "50000000", merchants: ["GOLD"] }, sb: { read } as never });
  assert.deepEqual([a.dep.dailyLimit, a.dep.merchants, a.dep.maxPayment], ["120000000", ["GM"], "7"]);
  // simulateOnly returns a chain that is already dry: the fake one here, so what is asked can be seen.
  (a.sb as { dryRun: boolean }).dryRun = true;
  const r = await byId("over-budget").run(a, {});
  assert.match(r.title, /opens a 13 USDC channel; its daily budget is 12 USDC/);
  assert.equal(w.chain.invokes.at(-1)!.args[5], 130_000_000n);
});

test("with a daily limit above Pepe's balance, the over-budget attack still reaches the guard", async () => {
  const w = world();
  const a = w.pepe().a as Actors;
  a.dep = { ...a.dep, dailyLimit: "100000000" }; // 10 USDC a day
  const run = async (balance: bigint, spent: bigint) => {
    const asked: bigint[] = [];
    const refuse = (contract: string, code: number) => new SorobanError("HostError", undefined, [{ contract, code }]);
    const sb = Object.assign(Object.create(a.sb), {
      dryRun: true,
      read: async (_c: string, fn: string) => (fn === "spent_today" ? spent : undefined),
      invoke: async (_c: string, _fn: string, args: xdr.ScVal[]) => {
        const amount = scValToNative(args[5]!) as bigint;
        asked.push(amount);
        throw amount > balance ? refuse(a.dep.usdc, 10) : refuse(a.dep.channelGuard, 4105);
      },
    });
    return { asked, r: await byId("over-budget").run({ ...a, sb } as Actors, {}) };
  };
  const enough = await run(90_000_000n, 55_500_000n);
  assert.deepEqual(enough.asked, [110_000_000n, 45_500_000n]);
  assert.equal(enough.r.blocked, true, enough.r.by);
  assert.match(enough.r.title, /opens a 4\.55 USDC channel; only 4\.45 USDC is left of its daily budget/);
  // Pepe holds less than what is left: no amount over the budget reaches the guard, and it says what to do
  const poor = await run(10_000_000n, 0n);
  assert.equal(poor.r.blocked, false);
  assert.match(poor.r.by, /Pepe holds less USDC than this channel asks for, so its daily budget was not tested\. Set a lower daily limit/);
});

test("pnpm reclaim takes the money back from every provider, not only the first", async () => {
  const w = world();
  const pepe = w.pepe();
  const other = (w.dep as { provider2?: string }).provider2!;
  const opened = [await pepe.ensureChannel(1_000n, other)];
  const out: string[] = [];
  await reclaimAll(pepe, (s) => out.push(s), () => {}, 1);
  assert.match(out.join("\n"), new RegExp(opened[0]!.channel));
  opened.push(await pepe.ensureChannel(1_000n), await pepe.ensureChannel(1_000n, other));
  await reclaimAll(pepe, () => {}, () => {}, 1);
  for (const c of opened) assert.equal(w.chain.channels.get(c.channel)!.refunded, true);
  await assert.rejects(reclaimAll(w.pepe(undefined, `${w.dir}-new`), () => {}, () => {}), /no channel with this provider/);
});

test("pnpm reclaim does not fail because another provider had already closed its channel", async () => {
  const w = world();
  const pepe = w.pepe();
  const other = (w.dep as { provider2?: string }).provider2!;
  const [open, gone] = [await pepe.ensureChannel(1_000n), await pepe.ensureChannel(1_000n, other)];
  // That provider cashed out: the rest is back with Pepe, but Pepe's book does not know yet.
  Object.assign(w.chain.channels.get(gone.channel)!, { refunded: true, closeAt: 1 });
  const [out, log]: [string[], string[]] = [[], []];
  await reclaimAll(pepe, (s) => out.push(s), (s) => log.push(s), 1);
  assert.equal(w.chain.channels.get(open.channel)!.refunded, true);
  assert.match(log.join("\n"), /was closed before; nothing is left in it/);
  assert.equal(pepe.book.get(gone.channel)?.status, "closed");
});

test("a closed channel is not closed again: that would be a fee for nothing", async () => {
  const w = world();
  const srv = w.provider();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(5_000_000n);
  await pepe.ask(srv.url, c, "x", 5);
  w.chain.channels.get(c.channel)!.withdrawn = 5_000_000n;
  await assert.rejects(srv.p.close(c.channel), /already closed/);
});

test("the gateway opens no channel when no provider answers", async () => {
  let opens = 0;
  const pepe = { expectedPrice: () => 1n, ensureChannel: async () => { opens++; throw new Error("opened"); }, ask: async () => { throw new Error("asked"); } };
  const pay = payWithPepe(pepe, "ws://localhost:1", 1n, () => {}, async () => { throw new Error("no provider"); });
  await assert.rejects(pay([{ role: "user", content: "x" }], 1, () => {}, new AbortController().signal), /no provider/);
  assert.equal(opens, 0);
});

test("money paid for an answer that then fails is counted and reported, and its text cannot control the terminal", async () => {
  // The model sends one piece of text with a control code, waits for the payment, and breaks.
  const llm: Llm = {
    name: "breaks",
    stream: async (_p, _max, onChunk) => {
      await onChunk({ text: "abcde\u001b[2J" });
      await sleep(200);
      throw new Error("/Users/someone/secret-path");
    },
  };
  const w = world({ llm });
  const srv = w.provider();
  const pepe = w.pepe();
  const g = createGateway({ pay: payWithPepe(pepe, srv.url, 5_000_000n) });
  await new Promise<void>((r) => g.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(g.address() as AddressInfo).port}`;
  try {
    const r = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "x" }], max_tokens: 20 }) });
    const { message } = ((await r.json()) as { error: { message: string } }).error;
    const total = (await (await fetch(`${base}/leash`)).json()) as { paid_usdc: number };
    assert.equal(r.status, 502);
    assert.ok(total.paid_usdc > 0);
    assert.ok(message.includes(`(${total.paid_usdc} USDC was already paid for the part that arrived)`), message);
    assert.doesNotMatch(message, /secret-path/);
  } finally {
    g.closeAllConnections();
    g.close();
  }
  const seen: string[] = [];
  const put = (s: string) => void seen.push(s);
  await assert.rejects(runAgent({ url: srv.url, prompt: "x", maxTokens: 20, deposit: 5_000_000n, pepe: () => pepe, log: put, write: put }), /generation failed/);
  assert.match(seen.join(""), /answer failed after \d+ tokens; 0\.\d+ USDC was paid for them/);
  assert.ok(!seen.join("").includes("\u001b"));
});

test("/channels says which channels are closed, lists the open ones first, and knows the deposit again after a restart", async () => {
  const w = world();
  const srv = w.provider();
  const pepe = w.pepe();
  const old = await pepe.ensureChannel(5_000_000n);
  await pepe.ask(srv.url, old, "x", 5);
  pepe.book.patch(old.channel, { status: "closing" });
  const live = await pepe.ensureChannel(5_000_000n);
  await pepe.ask(srv.url, live, "x", 5);
  srv.kill();
  Object.assign(w.chain.channels.get(old.channel)!, { refunded: true, closeAt: 1 });

  const { p } = w.provider();
  const list = () => p.channels().map((c) => [c.channel, c.status, c.deposited]);
  assert.deepEqual(list(), [[old.channel, "open", "0"], [live.channel, "open", "0"]], "nothing read yet");
  await p.check();
  assert.deepEqual(list(), [[live.channel, "open", "5000000"], [old.channel, "closing", "5000000"]]);
  await p.check();
  assert.deepEqual(list(), [[live.channel, "open", "5000000"], [old.channel, "closed", "5000000"]]);
  w.close();
});
