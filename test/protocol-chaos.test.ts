/**
 * Chaos: either side dies at a step of an answer or of an on-chain call, the RPC fails or lies, files are
 * damaged, the disk is full. Each test says what the next run finds, and that nothing signed is lost.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import fs, { chmodSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { PENDING_MS } from "../src/agent/pepe.ts";
import { LIST_PRICE } from "../src/lib/protocol.ts";
import { CREDIT_TOKENS, Provider } from "../src/provider/provider.ts";
import type { Invoke } from "./fake-chain.ts";
import { closeAll, fakeProvider, sleep, tempDir, voucher, words, world } from "./protocol-harness.ts";

const DEPOSIT = 5_000_000n;
const child = (dir: string, secret: string, ...args: string[]) => {
  const p = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "protocol-child.ts"), ...args], {
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, LEASH_DATA_DIR: dir, CHILD_SECRET: secret },
  });
  children.push(p);
  return p;
};

const now = Date.now;
/** Every child started here. A failed test does not reach its own kill. */
const children: ChildProcess[] = [];
after(() => {
  Date.now = now;
  for (const p of children) p.kill("SIGKILL");
  closeAll();
});

test("Pepe is killed (SIGKILL) at every step of a voucher: the next Pepe never signed less than it sent, pays the text it had not signed for, and gets its answer", async () => {
  await Promise.all(
    (["text-not-signed", "before-save", "saved-not-sent", "voucher-sent"] as const).map(async (step) => {
      const w = world();
      try {
        // One token at a time: the next one waits for the last one's voucher, so the debt left is the same on any machine.
        const srv = w.provider({
          llm: {
            name: "paced",
            async stream(_p, max, onChunk, signal) {
              const from = srv.p.bestVoucher(c.channel)?.amount ?? 0n;
              let n = 0;
              while (n < max && !signal.aborted) {
                await onChunk({ text: "abcde" });
                n++;
                while (!signal.aborted && (srv.p.bestVoucher(c.channel)?.amount ?? 0n) - from < BigInt(n) * LIST_PRICE) await sleep(1);
              }
              return { outputTokens: n, model: "paced" };
            },
          },
        });
        const pepe = w.pepe();
        const c = await pepe.ensureChannel(DEPOSIT);
        const p = child(w.dir, w.signer.secretHex, "pepe", srv.url, c.channel, step);
        const signal = await new Promise((r) => p.on("exit", (code, s) => r(s ?? code)));
        assert.equal(signal, "SIGKILL", step);
        await sleep(100);
        const held = srv.p.bestVoucher(c.channel)?.amount ?? 0n;
        const book = BigInt(w.pepe().book.get(c.channel)!.signed);
        // What was saved is never below what left.
        assert.equal(book, step === "saved-not-sent" || step === "voucher-sent" ? 3_000n : 2_000n, step);
        assert.ok(book >= held, step);
        const again = await w.pepe().ask(srv.url, c, "again", 10);
        assert.equal(again.tokens, 10, step);
        await sleep(50);
        assert.equal(again.paid, 10_000n, step);
        // Three tokens were delivered and two are in the book: the third is settled now. (Once its voucher
        // is out, a fourth token may have left before the socket fell.)
        const settled = again.settled ?? 0n;
        if (step === "voucher-sent") assert.ok(settled <= 1_000n, step);
        else assert.equal(settled, 3_000n - book, step);
        assert.equal(srv.p.bestVoucher(c.channel)?.amount, book + settled + 10_000n, step);
        assert.equal(w.cash(srv.p.bestVoucher(c.channel)!), book + settled + 10_000n);
      } finally {
        w.close();
      }
    }),
  );
});

test("the provider is killed (SIGKILL) in the middle of an answer: the next one still holds the last voucher, and Pepe continues", async () => {
  const w = world();
  const run = async () => {
    const c = [...w.chain.channels.entries()][0]!;
    const p = child(w.dir, w.key.secret(), "provider", JSON.stringify({ channel: c[0], token: w.dep.usdc, to: c[1].to, commitmentKey: c[1].commitmentKey, deposited: String(c[1].deposited) }));
    const vouchers: bigint[] = [];
    const url = await new Promise<string>((resolve) =>
      p.stdout.on("data", (d) => {
        for (const line of String(d).split("\n")) {
          if (line.startsWith("url ")) resolve(line.slice(4));
          if (line.startsWith("voucher ")) vouchers.push(BigInt(line.slice(8)));
        }
      }),
    );
    return { p, url, vouchers };
  };
  try {
    const pepe = w.pepe();
    const c = await pepe.ensureChannel(DEPOSIT);
    const first = await run();
    let n = 0;
    await assert.rejects(pepe.ask(first.url, c, "hi", 400, { onVoucher: () => void (++n === 20 && first.p.kill("SIGKILL")) }));
    const signed = BigInt(pepe.book.get(c.channel)!.signed);
    const saved = JSON.parse(readFileSync(join(w.dir, "provider-vouchers.json"), "utf8")) as Record<string, { amount: string }>;
    assert.ok(BigInt(saved[c.channel]!.amount) >= (first.vouchers.at(-1) ?? 0n), "a voucher it reported is not on disk");
    assert.ok(signed - BigInt(saved[c.channel]!.amount) <= BigInt(CREDIT_TOKENS) * LIST_PRICE, "at most a window is not on disk yet");
    const second = await run();
    const r = await w.pepe().ask(second.url, c, "again", 10);
    assert.equal(r.tokens, 10);
    // what the killed run delivered but Pepe had not signed yet: 0 or up to one credit window, by timing
    const settled = r.settled ?? 0n;
    assert.ok(settled <= BigInt(CREDIT_TOKENS) * LIST_PRICE);
    const due = signed + settled + 10_000n;
    for (let i = 0; i < 100 && second.vouchers.at(-1) !== due; i++) await sleep(10);
    assert.equal(second.vouchers.at(-1), due, "the first voucher of the new run settled the rest");
    second.p.kill("SIGKILL");
  } finally {
    w.close();
  }
});

test("Pepe dies before or after each on-chain call lands: the next Pepe finds every deposit and gets it back", async () => {
  const forever = new Promise<never>(() => {});
  for (const method of ["open", "top_up", "close_start", "refund"]) {
    for (const landed of [false, true]) {
      const name = `${method}, ${landed ? "landed" : "never sent"}`;
      const w = world();
      const real = w.sb.invoke;
      let armed = true;
      w.sb.invoke = (async (...a: Parameters<typeof real>) => {
        if (!armed || a[1] !== method) return real(...a);
        armed = false;
        if (landed) await real(...a);
        dead();
        return forever;
      }) as typeof real;
      let dead: () => void = () => {};
      const died = new Promise<void>((r) => (dead = r));
      const one = w.pepe();
      void (async () => {
        const c = await one.ensureChannel(1_000_000n);
        one.book.raiseSigned(c.channel, 950_000n);
        await one.ensureChannel(1_000_000n, undefined, () => {}, 100_000n);
        await one.reclaim(() => {}, undefined, 1);
      })().catch(() => {});
      await died;
      // The next process, once an open that was in flight can no longer land.
      const at = now();
      Date.now = () => at + PENDING_MS + 1_000;
      const two = w.pepe();
      const found = [...w.chain.channels.keys()];
      const c = await two.ensureChannel(1_000_000n, undefined, () => {}, 100_000n);
      Date.now = now;
      assert.equal(c.status, "open", name);
      await two.reclaim(() => {}, undefined, 1);
      for (const [id, ch] of w.chain.channels) assert.ok(ch.refunded, `${name}: ${id} still holds money`);
      assert.ok(found.length <= 1, name);
      w.close();
    }
  }
});

test("a full disk at any write: Pepe never sends what it has not saved, and the next run works", async () => {
  const realWrite = fs.writeFileSync;
  try {
    for (let failAt = 1; failAt <= 7; failAt++) {
      const w = world();
      const srv = fakeProvider((send, open) => {
        const start = BigInt(open.resume?.amount ?? 0);
        send({ type: "ready", pricePerToken: "1000", creditTokens: 32, model: "m", paid: String(start) });
        for (let i = 1n; i <= 5n; i++) send({ type: "tokens", text: "abcde", tokens: 1, owed: String(start + i * 1_000n) });
        send({ type: "done", outputTokens: 5, owed: String(start + 5_000n) });
      });
      let writes = 0;
      (fs as { writeFileSync: unknown }).writeFileSync = (...a: Parameters<typeof realWrite>) => {
        if (++writes === failAt) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
        return realWrite(...a);
      };
      syncBuiltinESMExports();
      const answer = async () => {
        const pepe = w.pepe();
        return pepe.ask(srv.url, await pepe.ensureChannel(DEPOSIT), "hi", 10);
      };
      const first = await answer().then(() => undefined, (e: Error) => e);
      // Writes 1 and 2 are the open (pending, then open); 3 to 7 are the five vouchers.
      assert.match(String(first?.message), /ENOSPC/, `write ${failAt}`);
      await sleep(10);
      const sent = srv.vouchers().map((m) => BigInt((m as { amount: string }).amount));
      const book = w.pepe().current();
      if (sent.length) assert.ok(BigInt(book!.signed) >= sent.at(-1)!, `write ${failAt}: sent ${sent.at(-1)}, saved ${book!.signed}`);
      if (failAt === 1) assert.equal(w.chain.invokes.length, 0, "no open is sent before it is written down");
      assert.deepEqual(readdirSync(w.dir).filter((f) => f !== "pepe-channels.json"), [], "no temporary file and no lock left behind");
      // Space again.
      assert.equal((await answer()).tokens, 5, `write ${failAt}`);
      assert.equal(w.chain.channels.size, 1, "one deposit only");
      srv.close();
      w.close();
    }
  } finally {
    (fs as { writeFileSync: unknown }).writeFileSync = realWrite;
    syncBuiltinESMExports();
  }
});

test("a read-only data directory: Pepe opens nothing and signs nothing", { skip: process.getuid?.() === 0 }, async () => {
  const w = world();
  const srv = w.provider({ dir: tempDir() });
  const pepe = w.pepe();
  chmodSync(w.dir, 0o500);
  try {
    await assert.rejects(pepe.ensureChannel(DEPOSIT), /EACCES/);
    assert.equal(w.chain.invokes.length, 0);
  } finally {
    chmodSync(w.dir, 0o700);
  }
  const c = await pepe.ensureChannel(DEPOSIT);
  chmodSync(w.dir, 0o500);
  try {
    await assert.rejects(pepe.ask(srv.url, c, "hi", 10), /could not save the voucher locally: EACCES$/);
    assert.equal(srv.p.bestVoucher(c.channel), undefined, "nothing unsaved was sent");
  } finally {
    chmodSync(w.dir, 0o700);
  }
  await sleep(20);
  assert.equal((await pepe.ask(srv.url, c, "hi", 10)).tokens, 10);
  w.close();
});

test("a truncated or emptied channel book stops Pepe before it spends, and the file is left as it was", async () => {
  const w = world();
  const pepe = w.pepe();
  await pepe.ensureChannel(DEPOSIT);
  const file = join(w.dir, "pepe-channels.json");
  const good = readFileSync(file, "utf8");
  for (const bad of [good.slice(0, good.length / 2), "", "\0".repeat(good.length), "null", "[]", "7"]) {
    writeFileSync(file, bad);
    await assert.rejects(w.pepe().ensureChannel(DEPOSIT), /is not valid JSON|is not an object/);
    await assert.rejects(w.pepe().reclaim(), /is not valid JSON|is not an object/);
    assert.equal(readFileSync(file, "utf8"), bad, "not overwritten: the owner can still repair it");
  }
  assert.equal(w.chain.channels.size, 1, "no second deposit");
  writeFileSync(file, good);
  assert.equal((await w.pepe().ensureChannel(DEPOSIT)).status, "open");
  w.close();
});

test("a truncated voucher file stops the provider at start, instead of starting it with no vouchers", () => {
  const w = world();
  const file = join(w.dir, "provider-vouchers.json");
  const good = JSON.stringify({ C: { ...voucher(w.signer, w.dep.usdc, 5n), unpaid: "0" } });
  for (const bad of [good.slice(0, 40), "", "\0".repeat(40)]) {
    writeFileSync(file, bad);
    process.env.LEASH_DATA_DIR = w.dir;
    assert.throws(() => new Provider(w.dep, w.key, {}, words()), /provider-vouchers\.json is not valid JSON/);
    assert.equal(readFileSync(file, "utf8"), bad);
  }
  w.close();
});

test("the RPC fails, then answers with an old deposit: no credit on a failed read, none past the deposit it shows, and the watcher tries again", async () => {
  const w = world();
  const srv = w.provider();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  const real = w.rpc.read;
  const refused = async (read: typeof real, why: RegExp) => {
    w.rpc.read = read;
    await assert.rejects(pepe.ask(srv.url, c, "hi", 10), why);
    await sleep(10);
  };
  await refused(async () => Promise.reject(new Error("fetch failed")), /could not read the channel on-chain/);
  // The read that admits the channel works, and the one before the second window of credit fails.
  let reads = 0;
  w.rpc.read = async (id) => (++reads > 1 ? Promise.reject(new Error("fetch failed")) : real(id));
  let got = "";
  await assert.rejects(pepe.ask(srv.url, c, "hi", 100, { onText: (t) => { got += t; } }), /could not check the channel on-chain/);
  assert.equal(got.length, CREDIT_TOKENS * 5, "nothing past the first window");
  w.rpc.read = real;
  assert.equal((await pepe.ask(srv.url, c, "hi", 40)).tokens, 40);
  await sleep(20);
  // A stale node still shows the deposit before a top-up: the provider serves only up to that.
  w.rpc.read = async (id) => ({ ...(await real(id)), deposited: 77_000n });
  const cut = await pepe.ask(srv.url, c, "hi", 40);
  assert.equal(cut.tokens, 5);
  // One failed pass of the watcher does not lose the channel.
  w.rpc.read = async () => Promise.reject(new Error("fetch failed"));
  await srv.p.check();
  w.chain.channels.get(c.channel)!.closeAt = 1;
  w.rpc.read = real;
  await srv.p.check();
  await assert.rejects(pepe.ask(srv.url, c, "hi", 5), /channel is closing/);
  w.close();
});

test("an open that fails for a network reason stays pending and blocks a second deposit; the RPC coming back settles it", async () => {
  const w = world();
  w.chain.after = (i: Invoke) => {
    if (i.method === "open") throw new Error("fetch failed");
  };
  const real = w.sb.server.getContractData;
  w.sb.server.getContractData = async () => Promise.reject(new Error("fetch failed"));
  const pepe = w.pepe();
  await assert.rejects(pepe.ensureChannel(DEPOSIT), /fetch failed/);
  await assert.rejects(w.pepe().ensureChannel(DEPOSIT), /may still land/);
  assert.equal(w.chain.channels.size, 1);
  w.sb.server.getContractData = real;
  w.chain.after = () => {};
  assert.equal((await w.pepe().ensureChannel(DEPOSIT)).status, "open");
  assert.equal(w.chain.channels.size, 1, "one deposit only");
  assert.ok(existsSync(join(w.dir, "pepe-channels.json")));
  w.close();
});

test("the clock jumps while an answer is paid: vouchers follow the text, not the time", async () => {
  const w = world({ llm: words(1, 1) });
  const srv = w.provider();
  const pepe = w.pepe();
  const c = await pepe.ensureChannel(DEPOSIT);
  let n = 0;
  try {
    const r = await pepe.ask(srv.url, c, "hi", 60, {
      onVoucher: () => {
        const jump = [86_400_000, -86_400_000, 0][++n % 3]!;
        Date.now = () => now() + jump;
      },
    });
    assert.equal(r.tokens, 60);
    assert.equal(r.paid, 60_000n);
  } finally {
    Date.now = now;
    w.close();
  }
});

before(() => {
  // A shell that sets these would change what the tests measure.
  delete process.env.LEASH_IDLE_MS;
});
