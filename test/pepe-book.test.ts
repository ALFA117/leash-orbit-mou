/** Pepe's channel book against a fake chain: no record that may hold money is ever lost. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { WebSocketServer } from "ws";
import { PENDING_MS, Pepe, type SavedChannel } from "../src/agent/pepe.ts";
import { runAgent } from "../src/agent/agent-run.ts";
import { ATTACKS } from "../src/demo/attacks.ts";
import type { Actors } from "../src/lib/actors.ts";
import { CommitmentSigner, readChannel } from "../src/lib/channel.ts";
import type { Llm } from "../src/lib/llm.ts";
import { SorobanError } from "../src/lib/soroban.ts";
import { Provider } from "../src/provider/provider.ts";
import { fakeChain } from "./fake-chain.ts";

/** A data directory of its own: Pepe reads LEASH_DATA_DIR when it is created. */
function fresh(): string {
  const dir = mkdtempSync(join(tmpdir(), "leash-book-"));
  process.env.LEASH_DATA_DIR = dir;
  return dir;
}

const opens = (chain: ReturnType<typeof fakeChain>["chain"]) => chain.invokes.filter((i) => i.method === "open");
const record = (over: Partial<SavedChannel>): SavedChannel => ({
  channel: StrKey.encodeContract(Buffer.from(Keypair.random().rawPublicKey())),
  provider: "G",
  commitmentPublicHex: "",
  signed: "0",
  status: "open",
  createdAt: Date.now(),
  ...over,
});

test("an open whose answer is lost after it was sent is found on chain, not forgotten", async () => {
  fresh();
  const s = CommitmentSigner.random();
  const { chain, actors } = fakeChain({ pinned: s });
  chain.after = (i) => {
    if (i.method === "open") throw new Error("fetch failed");
  };
  const pepe = new Pepe(actors(s));
  const c = await pepe.ensureChannel(5_000_000n);
  assert.equal(c.status, "open");
  assert.ok(chain.channels.has(c.channel), "the record names the channel that holds the deposit");
  chain.after = () => {};
  const again = await pepe.ensureChannel(5_000_000n);
  assert.equal(again.channel, c.channel);
  assert.equal(opens(chain).length, 1, "no second deposit");
});

test("an open that may still land blocks a second one; on the next start it is settled", async () => {
  fresh();
  const s = CommitmentSigner.random();
  const { chain, actors } = fakeChain({ pinned: s });
  // The network fails before anything is known: the open may or may not land.
  chain.before = (i) => {
    if (i.method === "open") throw new Error("socket hang up");
  };
  const pepe = new Pepe(actors(s));
  await assert.rejects(pepe.ensureChannel(5_000_000n), /socket hang up/);
  const [pending] = pepe.channels();
  assert.equal(pending?.status, "pending");
  assert.ok(pending.salt, "the salt is written down before sending");
  chain.before = () => {};
  await assert.rejects(pepe.ensureChannel(5_000_000n), /may still land/);
  assert.equal(opens(chain).length, 1);

  // It did land after all: a new process finds it.
  chain.channels.set(pending.channel, { from: chain.dep.pepeAccount, to: chain.dep.provider, commitmentKey: s.publicHex, deposited: 5_000_000n, withdrawn: 0n, refunded: false });
  const later = new Pepe(actors(s));
  assert.equal((await later.ensureChannel(5_000_000n)).channel, pending.channel);
  assert.equal(opens(chain).length, 1);

  // One that never landed is closed once it no longer can, and a new channel is opened.
  fresh();
  const third = new Pepe(actors(s));
  third.book.put(record({ provider: chain.dep.provider, status: "pending", createdAt: Date.now() - PENDING_MS - 1, commitmentPublicHex: s.publicHex }));
  const c = await third.ensureChannel(5_000_000n);
  assert.deepEqual(third.channels().map((x) => x.status), ["closed", "open"]);
  assert.equal(c.status, "open");
});

test("an open refused by the chain leaves a closed record, not a pending one", async () => {
  fresh();
  const s = CommitmentSigner.random();
  const { chain, actors } = fakeChain({ pinned: s });
  chain.pinned = CommitmentSigner.random().publicHex;
  const pepe = new Pepe(actors(s));
  await assert.rejects(pepe.ensureChannel(5_000_000n), /install the new voucher key/);
  assert.equal(opens(chain).length, 0, "Pepe does not send an open the guard would refuse");
  chain.pinned = s.publicHex;
  // Refused in simulation (here the daily budget): nothing was sent, so nothing can land later.
  chain.before = (i) => {
    if (i.method === "open") throw new SorobanError("HostError: Error(Auth, InvalidAction)", undefined, [{ contract: chain.dep.channelGuard, code: 4105 }]);
  };
  await assert.rejects(pepe.ensureChannel(5_000_000n), /InvalidAction/);
  assert.deepEqual(pepe.channels().map((c) => c.status), ["closed"]);
  chain.before = () => {};
  assert.equal((await pepe.ensureChannel(5_000_000n)).status, "open", "and the next try is not held up");
});

test("a channel that is closing is kept for reclaim, and a new one is opened", async () => {
  fresh();
  const s = CommitmentSigner.random();
  const { chain, actors } = fakeChain({ pinned: s });
  const pepe = new Pepe(actors(s));
  const first = await pepe.ensureChannel(5_000_000n);
  // The provider closed it while Pepe was away.
  chain.channels.get(first.channel)!.closeAt = chain.ledger + 12;
  const second = await pepe.ensureChannel(5_000_000n);
  assert.notEqual(second.channel, first.channel);
  assert.deepEqual(
    pepe.channels().map((c) => [c.channel, c.status]),
    [
      [first.channel, "closing"],
      [second.channel, "open"],
    ],
  );
  // Reclaim walks every channel that is not closed.
  const r = await pepe.reclaim(() => {}, undefined, 1);
  assert.equal(r.channels?.length, 2);
  assert.deepEqual(pepe.channels().map((c) => c.status), ["closed", "closed"]);
  assert.deepEqual(chain.invokes.filter((i) => i.method !== "open").map((i) => [i.contract, i.method]), [
    [second.channel, "close_start"],
    [first.channel, "refund"],
    [second.channel, "refund"],
  ]);
});

test("parallel calls open one channel", async () => {
  fresh();
  const s = CommitmentSigner.random();
  const { chain, actors } = fakeChain({ pinned: s });
  const pepe = new Pepe(actors(s));
  const all = await Promise.all([1, 2, 3, 4].map(() => pepe.ensureChannel(5_000_000n)));
  assert.equal(new Set(all.map((c) => c.channel)).size, 1);
  assert.equal(opens(chain).length, 1);
  // Each provider has its own line: one does not wait for the other.
  await Promise.all([pepe.ensureChannel(5_000_000n, chain.dep.provider2!), pepe.ensureChannel(5_000_000n)]);
  assert.equal(opens(chain).length, 2);
});

test("two processes writing one book lose nothing and never lower what was signed", async () => {
  const dir = fresh();
  const file = join(dir, "pepe-channels.json");
  const shared = record({ signed: "0" });
  const run = (name: string, n: number) =>
    new Promise<void>((resolve, reject) => {
      const p = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "book-writer.ts"), file, name, String(n), shared.channel], { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      p.stderr.on("data", (d) => (err += d));
      p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${name} exited ${code}: ${err}`))));
    });
  await Promise.all([run("one", 150), run("two", 200)]);
  const book = JSON.parse(readFileSync(file, "utf8")) as { version: number; channels: Record<string, SavedChannel> };
  assert.equal(book.version, 2);
  const by = (p: string) => Object.values(book.channels).filter((c) => c.provider === p);
  assert.equal(by("one").length, 150);
  assert.equal(by("two").length, 200);
  assert.deepEqual(by("two").map((c) => Number(c.signed)).sort((x, y) => x - y), Array.from({ length: 200 }, (_, i) => i + 1));
  assert.equal(book.channels[shared.channel]?.signed, "200", "the highest amount either process signed");
  assert.deepEqual(readdirSync(dir), ["pepe-channels.json"], "no temporary file and no lock left behind");
});

test("an old book is read, and the voucher secret it held is removed from disk", () => {
  const dir = fresh();
  const s = CommitmentSigner.random();
  const old = { GPROV: { channel: StrKey.encodeContract(Buffer.alloc(32, 5)), provider: "GPROV", commitmentSecretHex: s.secretHex, signed: "7000", openTx: "ab" } };
  writeFileSync(join(dir, "pepe-channels.json"), JSON.stringify(old));
  const pepe = new Pepe(fakeChain().actors(s));
  const c = pepe.current("GPROV");
  assert.deepEqual({ ...c, createdAt: 0 }, { channel: old.GPROV.channel, provider: "GPROV", commitmentPublicHex: s.publicHex, signed: "7000", status: "open", openTx: "ab", createdAt: 0 });
  assert.ok(!readFileSync(join(dir, "pepe-channels.json"), "utf8").includes(s.secretHex));
});

test("the voucher secret never reaches the book, and the provider still verifies every voucher", async () => {
  const dir = fresh();
  const s = CommitmentSigner.random();
  const key = Keypair.random();
  const { chain, sb, actors } = fakeChain({ pinned: s, provider: key.publicKey() });
  const llm: Llm = {
    name: "test-model",
    async stream(_p, max, onChunk) {
      for (let n = 0; n < max; n++) await onChunk({ text: "abcde" });
      return { outputTokens: max, model: "test-model", finish: "length" };
    },
  };
  const read = async (c: string) => ({ ...(await readChannel(sb as never, c)), wasmHash: "code", token: chain.dep.usdc });
  const provider = new Provider(chain.dep, key, {}, llm, read);
  const wss = new WebSocketServer({ port: 0 });
  wss.on("connection", (ws) => provider.handle(ws));
  try {
    const pepe = new Pepe(actors(s));
    const c = await pepe.ensureChannel(5_000_000n);
    const r = await pepe.ask(`ws://localhost:${(wss.address() as { port: number }).port}`, c, "hi", 10);
    assert.equal(r.paid, 10_000n);
    await new Promise((x) => setTimeout(x, 100)); // the last voucher is still on its way
    assert.equal(provider.bestVoucher(c.channel)?.amount, 10_000n, "the provider accepted Pepe's vouchers");
    assert.equal(pepe.current()?.signed, "10000");
    for (const f of readdirSync(dir)) {
      const text = readFileSync(join(dir, f), "utf8");
      assert.ok(!text.includes(s.secretHex), `${f} holds the voucher secret`);
    }
    assert.equal(opens(chain)[0]?.args[3], s.publicHex);
  } finally {
    for (const x of wss.clients) x.terminate();
    wss.close();
  }
});

test("a channel opened before the owner rotated the voucher key is not topped up: Pepe opens a new one", async () => {
  fresh();
  const oldKey = CommitmentSigner.random();
  const newKey = CommitmentSigner.random();
  const { chain, actors } = fakeChain({ pinned: oldKey });
  const first = await new Pepe(actors(oldKey)).ensureChannel(5_000_000n);
  // The owner calls set_commitment_key and gives Pepe the new key.
  chain.pinned = newKey.publicHex;
  const pepe = new Pepe(actors(newKey));
  // The old channel is nearly spent, so it would be topped up if it were still Pepe's.
  pepe.book.raiseSigned(first.channel, 4_990_000n);
  const second = await pepe.ensureChannel(5_000_000n, undefined, () => {}, 300_000n);
  assert.notEqual(second.channel, first.channel);
  assert.equal(chain.invokes.filter((i) => i.method === "top_up").length, 0);
  assert.equal(second.commitmentPublicHex, newKey.publicHex);
  assert.equal(pepe.book.get(first.channel)?.status, "closing", "kept for reclaim");
  // And a voucher for the old channel is refused before anything is sent.
  await assert.rejects(pepe.ask("ws://127.0.0.1:9", { ...first, status: "open" }, "hi", 10), /rotated/);
});

test("Pepe opens every channel with the voucher key the owner pinned, for both providers", async () => {
  fresh();
  const s = CommitmentSigner.random();
  const { chain, actors } = fakeChain({ pinned: s });
  const pepe = new Pepe(actors(s));
  await pepe.ensureChannel(5_000_000n, chain.dep.provider);
  await pepe.ensureChannel(5_000_000n, chain.dep.provider2!);
  const o = opens(chain);
  assert.deepEqual(o.map((i) => i.args[4]), [chain.dep.provider, chain.dep.provider2]);
  for (const i of o) {
    assert.equal(i.contract, chain.dep.factory);
    assert.equal(i.args[3], s.publicHex, "commitment_key is the pinned key");
    assert.equal(i.signer?.account, chain.dep.pepeAccount, "signed by Pepe's smart account");
  }
});

test("the thief attack uses a voucher key other than the pinned one, and channel-guard refuses it with #4115", async () => {
  const s = CommitmentSigner.random();
  const { chain, actors } = fakeChain({ pinned: s });
  const a = actors(s) as Actors;
  const r = await ATTACKS.find((x) => x.id === "thief-voucher-key")!.run(a, {});
  const [open] = opens(chain);
  assert.ok(open && open.args[3] !== s.publicHex, "the thief's key");
  assert.equal(r.blocked, true);
  assert.match(r.by, /#4115/);
});

test("an open in flight does not hold up a request that a usable open channel can pay", async () => {
  fresh();
  const s = CommitmentSigner.random();
  const { chain, actors } = fakeChain({ pinned: s });
  const pepe = new Pepe(actors(s));
  const open = await pepe.ensureChannel(5_000_000n);
  // Another process is opening a second channel right now (not on chain yet, still young).
  pepe.book.put(record({ provider: chain.dep.provider, status: "pending", commitmentPublicHex: s.publicHex }));
  assert.equal((await pepe.ensureChannel(5_000_000n)).channel, open.channel);
  // Only a new open waits for it.
  pepe.book.raiseSigned(open.channel, 5_000_000n);
  await assert.rejects(pepe.ensureChannel(5_000_000n), /may still land/);
  assert.equal(opens(chain).length, 1);
});

test("reclaim walks a pending record: one that landed is reclaimed, one that did not is reported", async () => {
  fresh();
  const s = CommitmentSigner.random();
  const { chain, actors } = fakeChain({ pinned: s });
  const pepe = new Pepe(actors(s));
  const landed = record({ provider: chain.dep.provider, status: "pending", commitmentPublicHex: s.publicHex });
  const missing = record({ provider: chain.dep.provider, status: "pending", commitmentPublicHex: s.publicHex });
  pepe.book.put(landed, missing);
  // reconcile cannot reach the chain for the first one, so it stays pending until reclaim's own read.
  let reads = 0;
  const get = chain.channels.get.bind(chain.channels);
  chain.channels.get = (id: string) => {
    if (id === landed.channel && reads++ === 0) throw Object.assign(new Error("fetch failed"), { code: undefined });
    return get(id);
  };
  chain.channels.set(landed.channel, { from: chain.dep.pepeAccount, to: chain.dep.provider, commitmentKey: s.publicHex, deposited: 5_000_000n, withdrawn: 0n, refunded: false });
  const logs: string[] = [];
  const r = await pepe.reclaim((x) => logs.push(x), undefined, 1);
  assert.equal(r.channel, landed.channel);
  assert.equal(pepe.book.get(landed.channel)?.status, "closed");
  assert.equal(pepe.book.get(missing.channel)?.status, "pending", "never dropped while its open may land");
  assert.ok(logs.some((l) => l.includes(missing.channel) && /not landed/.test(l)));
});

/** A provider that streams `tokens` tokens per answer, on a fake chain, and one `pnpm agent` run against it. */
async function agentRuns(o: { deposit: bigint; maxTokens: number; prompt?: string; tokens?: number; maxPrice?: bigint; inputPrice?: bigint }) {
  fresh();
  const s = CommitmentSigner.random();
  const key = Keypair.random();
  const { chain, sb, actors } = fakeChain({ pinned: s, provider: key.publicKey() });
  const llm: Llm = {
    name: "mock",
    async stream(_p, max, onChunk) {
      const n = Math.min(max, o.tokens ?? max);
      for (let i = 0; i < n; i++) await onChunk({ text: "abcde" });
      return { outputTokens: n, model: "mock", finish: n === max ? "length" : "stop" };
    },
  };
  const read = async (c: string) => ({ ...(await readChannel(sb as never, c)), wasmHash: "code", token: chain.dep.usdc });
  const provider = new Provider(chain.dep, key, {}, llm, read, { inputPricePerToken: o.inputPrice ?? 0n });
  const wss = new WebSocketServer({ port: 0 });
  wss.on("connection", (ws) => provider.handle(ws));
  const url = `ws://localhost:${(wss.address() as { port: number }).port}`;
  // Each run is a new process: a new Pepe that remembers no price, only the book.
  const newPepe = () => new Pepe(actors(s), o.maxPrice ?? 1_000n, o.inputPrice ?? 0n);
  const run = async () => {
    const logs: string[] = [];
    const r = await runAgent({ url, prompt: o.prompt ?? "hi", maxTokens: o.maxTokens, deposit: o.deposit, pepe: newPepe, check: async () => {}, log: (x) => logs.push(x), write: () => {} });
    for (let i = 0; i < 500 && wss.clients.size > 0; i++) await new Promise((x) => setTimeout(x, 5)); // the provider lets go of the channel
    return { ...r, summary: logs.at(-1)! };
  };
  const moves = () => chain.invokes.map((i) => i.method);
  const close = () => {
    for (const x of wss.clients) x.terminate();
    wss.close();
  };
  return { run, moves, newPepe, close, chain };
}

test("pnpm agent tops up a channel that cannot pay the prompt any more, instead of being refused on every run", async () => {
  // 10 input tokens + 15 output tokens = 25,000 of a 30,000 deposit. The 5,000 left cannot pay the next prompt.
  const a = await agentRuns({ deposit: 30_000n, maxTokens: 15, prompt: "x".repeat(50), inputPrice: 1_000n });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await a.run()).paid, 25_000n);
    assert.deepEqual(a.moves(), ["open", "top_up", "top_up"]);
    assert.equal(a.newPepe().channels().length, 1);
  } finally {
    a.close();
  }
});

test("an empty channel that channel-guard does not know is replaced; any other refused top-up still stops Pepe", async () => {
  const a = await agentRuns({ deposit: 5_000_000n, maxTokens: 25 });
  try {
    await a.run();
    const first = a.newPepe().current()!;
    a.newPepe().book.raiseSigned(first.channel, 5_000_000n); // nothing left
    let code = 4105;
    a.chain.before = (i) => {
      if (i.method === "top_up") throw new SorobanError(`HostError: Error(Auth, InvalidAction) (#${code})`, undefined, [{ contract: a.chain.dep.channelGuard, code }]);
    };
    for (code of [4105, 4114]) await assert.rejects(a.run(), new RegExp(`#${code}`));
    assert.equal(a.newPepe().current()?.channel, first.channel, "budget spent or frozen: the channel is kept");
    assert.equal(opens(a.chain).length, 1, "and no other one is opened");
    code = 4109; // UnknownChannel
    assert.equal((await a.run()).paid, 25_000n);
    assert.equal((await a.run()).paid, 25_000n);
    assert.deepEqual(a.moves(), ["open", "top_up", "top_up", "top_up", "open"], "one new channel, used by both runs");
    assert.deepEqual(a.newPepe().channels().map((c) => c.status), ["closing", "open"], "the old one is left for reclaim");
  } finally {
    a.close();
  }
});

test("pnpm agent with the default settings: no extra deposit while a whole answer still fits, then one top-up", async () => {
  // 0.5 USDC, 300 tokens at 0.0001 USDC: the threshold is 300,000 base units (0.03 USDC).
  const a = await agentRuns({ deposit: 5_000_000n, maxTokens: 300, tokens: 10 });
  try {
    await a.run();
    const pepe = a.newPepe();
    const c = pepe.current()!;
    pepe.book.raiseSigned(c.channel, 4_700_000n); // exactly 300,000 left
    await a.run();
    assert.deepEqual(a.moves(), ["open"], "a whole answer fits: nothing is sent");
    await a.run(); // 290,000 left
    await a.run();
    assert.deepEqual(a.moves(), ["open", "top_up"]);
  } finally {
    a.close();
  }
});

test("pnpm agent never keeps adding deposits because Pepe's price cap is far above the real price", async () => {
  // At the cap one answer could cost 3 USDC (six deposits); the provider really asks 0.0001 per token.
  const a = await agentRuns({ deposit: 5_000_000n, maxTokens: 300, tokens: 10, maxPrice: 100_000n });
  try {
    for (let i = 0; i < 8; i++) await a.run();
    assert.deepEqual(a.moves(), ["open", "top_up"], "at most one deposit beyond the first");
  } finally {
    a.close();
  }
});

test("the agent's summary says once when an answer also settled earlier unpaid tokens", async () => {
  const a = await agentRuns({ deposit: 5_000_000n, maxTokens: 25 });
  try {
    assert.doesNotMatch((await a.run()).summary, /settled/);
    const pepe = a.newPepe();
    pepe.acknowledge(pepe.a.dep.provider, 30_000n);
    pepe.acknowledge(pepe.a.dep.provider, 2_000n);
    const r = await a.run();
    assert.equal(r.paid, 25_000n, "the answer alone");
    assert.equal(r.settled, 32_000n, "both debts");
    assert.match(r.summary, /paid 0\.0025 USDC \(also settled 0\.0032 USDC of earlier unpaid tokens\) in /);
    assert.equal(a.newPepe().current()?.signed, "82000", "25,000 + 32,000 + 25,000");
    const next = await a.run();
    assert.equal(next.settled, undefined);
    assert.doesNotMatch(next.summary, /settled/);
  } finally {
    a.close();
  }
});

test("a voucher that cannot be saved locally is not sent, and the error says so (not 'bad message from the provider')", async () => {
  fresh();
  const s = CommitmentSigner.random();
  const { actors } = fakeChain({ pinned: s });
  const pepe = new Pepe(actors(s));
  const c = record({ provider: "G", commitmentPublicHex: s.publicHex });
  pepe.book.put(c);
  const vouchers: unknown[] = [];
  const wss = new WebSocketServer({ port: 0 });
  wss.on("connection", (ws) =>
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw)) as { type: string };
      if (m.type === "voucher") return void vouchers.push(m);
      ws.send(JSON.stringify({ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "t", paid: "0" }));
      ws.send(JSON.stringify({ type: "tokens", text: "hello", tokens: 1, owed: "1000" }));
    }),
  );
  pepe.book.raiseSigned = () => {
    throw new Error("another process has held the lock for over 10 s");
  };
  try {
    await assert.rejects(pepe.ask(`ws://localhost:${(wss.address() as { port: number }).port}`, c, "hi", 10, { idleMs: 2000 }), /could not save the voucher locally: another process/);
    assert.equal(vouchers.length, 0);
  } finally {
    for (const x of wss.clients) x.terminate();
    wss.close();
  }
});
