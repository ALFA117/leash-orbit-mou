/**
 * Seeded fuzzing of both sides of the payment protocol, over real WebSockets on the fake chain.
 * The seed is fixed, so a failure repeats: FUZZ_SEED and FUZZ_ROUNDS explore further by hand.
 *
 * Provider: whatever a client sends, it never streams more than its credit window unpaid, never keeps a
 * voucher the channel would not pay, never holds more than was signed, and lets go of every channel.
 * Pepe: whatever a provider sends, every voucher is for its own channel, above the last one, for text it
 * accepted, at the price that provider asked, never when that price is above Pepe's cap, and inside the
 * per-request cap. What it pays for "earlier" debts stays under one credit window for the whole channel.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Networks, StrKey } from "@stellar/stellar-sdk";
import { CommitmentSigner, commitmentBytes, verifyVoucher } from "../src/lib/channel.ts";
import { estimateTokens } from "../src/lib/llm.ts";
import { LIST_PRICE, parseAgentMsg, parseProviderMsg } from "../src/lib/protocol.ts";
import { CREDIT_TOKENS } from "../src/provider/provider.ts";
import { BASE, L, ORDER_2, add, encode, mul } from "./ed25519-torsion.ts";
import { client, closeAll, fakeProvider, type Rng, rng, sleep, voucher, words, world } from "./protocol-harness.ts";

const SEED = Number(process.env.FUZZ_SEED ?? 20261225);
const ROUNDS = Number(process.env.FUZZ_ROUNDS ?? 25);
/** Only the default run is known to reach every case. Another seed, or a slow machine with it, may miss one, and that is no bug. */
const COUNTED = process.env.FUZZ_SEED === undefined && process.env.FUZZ_ROUNDS === undefined;

after(closeAll);

const deep = (n: number) => "[".repeat(n) + "]".repeat(n);
const ODD: unknown[] = [
  null, true, false, 0, -0, -1, 1.5, 1e308, 2 ** 53, Number.MAX_SAFE_INTEGER, "", " ", "0", "-1", "+1", "1e3", "0x10", "1n", "NaN", "١٢٣", "９", "9".repeat(39), "9".repeat(40), "9".repeat(5_000),
  [], [[]], {}, { toString: "x" }, { length: 5 }, { type: "voucher" }, "\u0000", "\ud800", "💸".repeat(50), "\u202e\u2028", "__proto__", "constructor", "a".repeat(20_001),
];
const KEYS = ["__proto__", "constructor", "prototype", "toString", "hasOwnProperty", "then", "toJSON"];

/** Breaks one message in one way: a field replaced, dropped or added, or the text cut, doubled or nested. */
function mutate(r: Rng, m: Record<string, unknown>): string {
  const keys = Object.keys(m);
  const x: Record<string, unknown> = { ...m };
  switch (r.int(7)) {
    case 0:
    case 1:
      x[r.pick(keys)] = r.pick(ODD);
      return JSON.stringify(x);
    case 2:
      delete x[r.pick(keys)];
      return JSON.stringify(x);
    case 3:
      return JSON.stringify(x).replace("{", `{"${r.pick(KEYS)}":${JSON.stringify(r.pick(ODD))},`);
    case 4: {
      const s = JSON.stringify(x);
      return s.slice(0, r.int(s.length));
    }
    case 5:
      return JSON.stringify(x) + r.pick(["", " ", "}", "\u0000", JSON.stringify(x)]);
    default:
      return `{"type":${JSON.stringify(m.type)},"x":${deep(1 + r.int(5_000))}}`;
  }
}

test("fuzz: the parsers return a clean message or nothing, never throw, and never touch Object.prototype", () => {
  const r = rng(SEED);
  const sig = "ab".repeat(64);
  const agent = [
    { type: "open", channel: "C", prompt: "hi", maxTokens: 5, resume: { amount: "5", sig } },
    { type: "open", channel: "C", prompt: [{ role: "user", content: "hi" }], maxTokens: 5 },
    { type: "voucher", amount: "5", sig },
  ];
  const provider = [
    { type: "ready", pricePerToken: "1", creditTokens: 32, model: "m", paid: "0", inputTokens: 1, inputPricePerToken: "1" },
    { type: "tokens", text: "hello", tokens: 1, owed: "1" },
    { type: "done", outputTokens: 1, owed: "1", finish: "stop" },
    { type: "error", reason: "x" },
  ];
  const digits = /^\d{1,39}$/;
  let kept = 0;
  for (let i = 0; i < ROUNDS * 50; i++) {
    const a = parseAgentMsg(mutate(r, r.pick(agent)));
    if (a?.type === "voucher") assert.ok(digits.test(a.amount) && /^[0-9a-f]{128}$/i.test(a.sig));
    if (a?.type === "open") {
      assert.ok(typeof a.channel === "string" && Number.isSafeInteger(a.maxTokens) && a.maxTokens > 0);
      assert.ok(typeof a.prompt === "string" || a.prompt.every((m) => typeof m.content === "string"));
      if (a.resume) assert.ok(digits.test(a.resume.amount));
    }
    const p = parseProviderMsg(mutate(r, r.pick(provider)));
    if (p && "owed" in p) assert.ok(digits.test(p.owed));
    if (p?.type === "ready") assert.ok(digits.test(p.pricePerToken) && digits.test(p.paid) && (p.inputTokens === undefined) === (p.inputPricePerToken === undefined));
    if (a) kept++;
    if (p) kept++;
  }
  assert.ok(kept > ROUNDS * 5, "some messages must survive, or nothing was tested");
  assert.equal(Object.keys(Object.prototype).length, 0);
  assert.equal(({} as { type?: unknown }).type, undefined);
});

test("fuzz: a hostile client never gets more than the credit window unpaid, and never leaves a voucher the channel would refuse", async () => {
  const r = rng(SEED + 1);
  const w = world({ options: { afterDoneMs: 20 } });
  const thief = CommitmentSigner.random();
  try {
    const srv = w.provider();
    const channels: string[] = [];
    for (let i = 0; i < 4; i++) {
      const c = await w.pepe().ensureChannel(5_000_000n);
      channels.push(c.channel);
      // The next ensureChannel must open another one.
      w.pepe().book.patch(c.channel, { status: "closing" });
    }
    const delivered = new Map<string, number>();
    const signed = new Map<string, bigint>();
    const attack = async (channel: string, rr: Rng) => {
      const c = await client(srv.url);
      let best = signed.get(channel) ?? 0n;
      const sign = (amount: bigint) => {
        if (amount > (signed.get(channel) ?? 0n)) signed.set(channel, amount);
        return { type: "voucher", ...voucher(w.signer, channel, amount) };
      };
      const open = { type: "open", channel, prompt: "x", maxTokens: 1 + rr.int(200), ...(rr.chance(0.6) && best > 0n ? { resume: voucher(w.signer, channel, best) } : {}) };
      if (rr.chance(0.15)) c.say(mutate(rr, open));
      c.say(open);
      for (let step = 0; step < 25 && c.ws.readyState === c.ws.OPEN; step++) {
        await sleep(rr.int(3));
        const last = c.got.filter((m) => m.type === "tokens").at(-1) as { owed: string } | undefined;
        const owed = BigInt(last?.owed ?? best);
        const k = rr.int(12);
        if (k < 7 && owed > best) {
          best = k < 6 ? owed : best + 1n; // all of it, or one base unit
          c.say(sign(best));
        }
        else if (k === 7) c.say({ type: "voucher", ...voucher(thief, channel, owed + 1n) });
        else if (k === 8) c.say({ type: "voucher", ...voucher(w.signer, rr.pick(channels.filter((x) => x !== channel)), owed) });
        else if (k === 9) c.say({ type: "voucher", ...voucher(w.signer, channel, owed, Networks.PUBLIC) });
        else if (k === 10) c.say(mutate(rr, { type: "voucher", ...voucher(thief, channel, owed) }));
        else if (k === 11 && rr.chance(0.3)) c.say(rr.pick([open, Buffer.from([0xff, 0xfe, 0]), deep(30_000), '{"type":"done"}']));
      }
      await sleep(10);
      c.ws.terminate();
      await c.ended();
      delivered.set(channel, (delivered.get(channel) ?? 0) + c.tokens());
    };
    for (let i = 0; i < ROUNDS; i++) {
      // One attacker per channel, so what each channel got is known exactly.
      const seeds = channels.map(() => r.int(2 ** 31));
      await Promise.all(channels.map((ch, k) => attack(ch, rng(seeds[k]!))));
    }
    await sleep(30);
    let total = 0;
    for (const ch of channels) {
      const best = srv.p.bestVoucher(ch);
      const paid = best?.amount ?? 0n;
      const got = delivered.get(ch) ?? 0;
      total += got;
      assert.ok(paid <= (signed.get(ch) ?? 0n), "the provider holds more than was signed");
      assert.ok(BigInt(got) * LIST_PRICE - paid <= BigInt(CREDIT_TOKENS) * LIST_PRICE, `${got} tokens for ${paid} on ${ch}`);
      if (best) assert.equal(w.cash(best), paid, "the channel pays the best voucher in full");
    }
    // How much moves depends on how fast the machine is, so this only shows that something did.
    if (COUNTED) assert.ok(total > 50, `only ${total} tokens moved: the fuzz tested nothing`);
    assert.equal((srv.p as unknown as { live: Map<string, unknown> }).live.size, 0, "a channel stayed locked");
    assert.equal(srv.wss.clients.size, 0, "a socket stayed open");
  } finally {
    w.close();
  }
});

test("fuzz: a hostile provider never gets a voucher for text it did not send, above the cap, or for another channel", async () => {
  const r = rng(SEED + 2);
  const w = world();
  const cap = LIST_PRICE;
  try {
    const pepe = w.pepe(cap);
    const c = await pepe.ensureChannel(1_000_000_000n);
    let vouchers = 0;
    let refused = 0;
    let tooDear = 0;
    let capped = 0;
    for (let i = 0; i < ROUNDS * 4; i++) {
      // Every other round is well formed and long for its maximum, so the per-request cap is really reached.
      const clean = i % 2 === 0;
      const rr = rng(r.int(2 ** 31));
      const start = BigInt(pepe.book.get(c.channel)!.signed);
      const maxTokens = 1 + rr.int(clean ? 5 : 60);
      const oldBefore = BigInt(pepe.book.get(c.channel)!.carried ?? 0);
      let asked: bigint | undefined;
      let accepted = "";
      const p = fakeProvider((send) => {
        const price = rr.pick([cap, cap, cap, cap / 2n, 1n, cap + 1n, 0n]);
        const say = (m: Record<string, unknown>) => {
          const raw = !clean && rr.chance(0.04) ? mutate(rr, m) : JSON.stringify(m);
          const read = parseProviderMsg(raw);
          if (read?.type === "ready") asked ??= BigInt(read.pricePerToken);
          send(raw);
        };
        const ready = { type: "ready", pricePerToken: price.toString(), creditTokens: 32, model: "m", paid: (clean || rr.chance(0.95) ? start : start + 1n).toString(), ...(rr.chance(0.2) ? { unpaid: String(rr.int(4_000)) } : {}) };
        const old = BigInt(ready.unpaid ?? 0);
        if (clean || rr.chance(0.97)) say(ready);
        let sent = "";
        for (let k = 0; k < 40; k++) {
          const text = rr.pick(["abcde", "a", "", "💸💸", "\ud83d", "é".repeat(rr.int(40)), "x".repeat(rr.int(30))]);
          sent += text;
          const honest = start + old + BigInt(estimateTokens(sent)) * price;
          say({ type: "tokens", text, tokens: rr.int(9), owed: (clean || rr.chance(0.97) ? honest : honest + BigInt(rr.int(1_000_000))).toString() });
          if (!clean && rr.chance(0.01)) say(ready);
        }
        say({ type: "done", outputTokens: 40, owed: "0" });
      });
      await pepe.ask(p.url, c, "hi", maxTokens, { idleMs: 500, onText: (t) => { accepted += t; } }).catch((e: Error) => {
        refused++;
        if (/per-request cap/.test(e.message)) capped++;
      });
      await sleep(5);
      if (asked !== undefined && asked > cap) {
        tooDear++;
        assert.equal(p.vouchers().length, 0, `signed at ${asked} per token, above the cap`);
      }
      const old = BigInt(pepe.book.get(c.channel)!.carried ?? 0) - oldBefore;
      assert.ok(oldBefore + old <= BigInt(CREDIT_TOKENS) * cap, "more than one window of old debt on one channel");
      let last = start;
      for (const m of p.vouchers()) {
        const amount = BigInt((m as { amount: string }).amount);
        assert.ok(verifyVoucher({ channel: c.channel, amount, sig: (m as { sig: string }).sig }, w.signer.publicHex, Networks.TESTNET), "a voucher for something else");
        assert.ok(amount > last, "vouchers only go up");
        assert.ok(amount - start - old <= BigInt(estimateTokens(accepted)) * asked!, `signed ${amount - start} for ${accepted.length} characters at ${asked}`);
        assert.ok(amount - start - old <= 2n * BigInt(maxTokens) * cap, "above the per-request cap");
        last = amount;
        vouchers++;
      }
      assert.ok(BigInt(pepe.book.get(c.channel)!.signed) >= last, "the book never says less than Pepe signed");
      p.close();
    }
    if (COUNTED) assert.ok(vouchers > 40 && refused > 3 && tooDear > 1 && capped > 1, `${vouchers} vouchers, ${refused} refusals, ${tooDear} too dear, ${capped} capped`);
  } finally {
    w.close();
  }
});

test("a voucher key with a torsion part: the check accepts exactly the signatures the network's equation accepts", () => {
  // The payer picks the voucher key, so it can pick A' = a·B + T, with T the point of order 2. Its signature
  // (R = r·B, S = r + k·a) gives S·B - k·A' = R - k·T: equal to R only when k is even. The network computes
  // k mod L and clears no cofactor, so it refuses the odd ones. A provider that took them would be paid nothing.
  const le = (b: Uint8Array) => b.reduceRight((n, x) => (n << 8n) | BigInt(x), 0n);
  const ch = StrKey.encodeContract(Buffer.alloc(32, 7));
  const r = rng(SEED + 3);
  const a = BigInt(r.int(2 ** 31)) + 2n ** 40n;
  const key = encode(add(mul(a, BASE), ORDER_2));
  const seen = { even: 0, odd: 0 };
  for (let i = 1; i <= 12; i++) {
    const nonce = BigInt(i) + 2n ** 20n;
    const R = encode(mul(nonce, BASE));
    const k = le(createHash("sha512").update(Buffer.concat([R, key, commitmentBytes(ch, 1_000n, Networks.TESTNET)])).digest()) % L;
    let S = (nonce + k * a) % L;
    const s = Buffer.from(Array.from({ length: 32 }, () => { const x = Number(S & 0xffn); S >>= 8n; return x; }));
    const ours = verifyVoucher({ channel: ch, amount: 1_000n, sig: Buffer.concat([R, s]).toString("hex") }, key.toString("hex"), Networks.TESTNET);
    assert.equal(ours, k % 2n === 0n, `nonce ${i}`);
    seen[ours ? "even" : "odd"]++;
  }
  assert.ok(seen.even > 0 && seen.odd > 0, JSON.stringify(seen));
});

test("600 broken connections leave no socket, no locked channel and no growing memory", { timeout: 60_000 }, async () => {
  const r = rng(SEED + 4);
  const w = world({ llm: words(1), options: { afterDoneMs: 5 } });
  try {
    const srv = w.provider();
    const c = await w.pepe().ensureChannel(5_000_000n);
    const burst = async (n: number) => {
      for (let i = 0; i < n; i += 20)
        await Promise.all(
          Array.from({ length: 20 }, async () => {
            const a = await client(srv.url);
            a.say(mutate(r, { type: "open", channel: r.pick([c.channel, "x"]), prompt: "x", maxTokens: 5 }));
            a.say(r.pick(["{", "null", "[]", '"open"', "1e999", { type: "voucher", amount: "1", sig: "00".repeat(64) }]));
            await sleep(1);
            a.ws.terminate();
          }),
        );
      await sleep(50);
    };
    // Collect first, so what is left is what something still holds on to.
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const settled = async (n: number) => {
      await burst(n);
      gc();
      return process.memoryUsage().heapUsed;
    };
    const warm = await settled(200);
    const end = await settled(400);
    assert.equal(srv.wss.clients.size, 0);
    assert.equal((srv.p as unknown as { live: Map<string, unknown> }).live.size, 0);
    assert.ok(end - warm < 8 * 1024 * 1024, `the heap grew ${(end - warm) / 1048576} MiB`);
  } finally {
    w.close();
  }
});
