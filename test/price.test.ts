/** The price per token: the provider's PRICE_PER_TOKEN, Pepe's MAX_PRICE_PER_TOKEN, and a paid answer at each. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { WebSocketServer } from "ws";
import { Pepe } from "../src/agent/pepe.ts";
import { CommitmentSigner, readChannel } from "../src/lib/channel.ts";
import type { Llm } from "../src/lib/llm.ts";
import { formatPrice, parsePrice, priceFromEnv } from "../src/lib/price.ts";
import { LIST_PRICE } from "../src/lib/protocol.ts";
import { Provider } from "../src/provider/provider.ts";
import { fakeChain } from "./fake-chain.ts";

/** Sets environment variables for one test, then puts the old values back. */
async function withEnv(vars: Record<string, string | undefined>, run: () => Promise<void> | void): Promise<void> {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const set = (v: Record<string, string | undefined>) => {
    for (const [k, x] of Object.entries(v)) {
      if (x === undefined) delete process.env[k];
      else process.env[k] = x;
    }
  };
  set(vars);
  try {
    await run();
  } finally {
    set(old);
  }
}

test("a price is USDC base units, or USDC with a decimal point", () => {
  assert.equal(parsePrice("1000"), 1000n);
  assert.equal(parsePrice("0.0001"), 1000n);
  assert.equal(parsePrice(" 3 "), 3n);
  assert.equal(parsePrice("0.0000003"), 3n);
  assert.equal(parsePrice(".5"), 5_000_000n);
  assert.equal(parsePrice("1.5"), 15_000_000n);
  assert.equal(formatPrice(1000n), "0.0001 USDC");
  assert.equal(formatPrice(15_000_000n), "1.5 USDC");
  for (const bad of ["", "0", "0.0", "-1", "+1", "1e3", "0x10", "abc", "1.", "0.00000001", "1,000"]) {
    assert.throws(() => parsePrice(bad, "PRICE_PER_TOKEN"), /PRICE_PER_TOKEN/, `"${bad}" should be refused`);
  }
});

test("an unset or empty variable means the list price; a bad one stops the start", async () => {
  await withEnv({ PRICE_PER_TOKEN: undefined }, () => assert.equal(priceFromEnv("PRICE_PER_TOKEN"), LIST_PRICE));
  await withEnv({ PRICE_PER_TOKEN: "" }, () => assert.equal(priceFromEnv("PRICE_PER_TOKEN"), LIST_PRICE));
  await withEnv({ PRICE_PER_TOKEN: "0.0000002" }, () => assert.equal(priceFromEnv("PRICE_PER_TOKEN"), 2n));
  await withEnv({ PRICE_PER_TOKEN: "free" }, () => assert.throws(() => priceFromEnv("PRICE_PER_TOKEN"), /PRICE_PER_TOKEN "free" is not a price/));
});

/** A provider and Pepe on a fake chain, talking over a local WebSocket. */
async function pair(o: { providerPrice?: bigint; pepeMax?: bigint }) {
  process.env.LEASH_DATA_DIR = mkdtempSync(join(tmpdir(), "leash-price-"));
  const s = CommitmentSigner.random();
  const key = Keypair.random();
  const { chain, sb, actors } = fakeChain({ pinned: s, provider: key.publicKey() });
  const llm: Llm = {
    name: "mock",
    async stream(_p, max, onChunk) {
      for (let n = 0; n < max; n++) await onChunk({ text: "abcde" });
      return { outputTokens: max, model: "mock", finish: "length" };
    },
  };
  const read = async (c: string) => ({ ...(await readChannel(sb as never, c)), wasmHash: "code", token: chain.dep.usdc });
  const provider = new Provider(chain.dep, key, {}, llm, read, o.providerPrice === undefined ? {} : { pricePerToken: o.providerPrice });
  const pepe = new Pepe(actors(s), ...(o.pepeMax === undefined ? [] : [o.pepeMax]));
  const wss = new WebSocketServer({ port: 0 });
  wss.on("connection", (ws) => provider.handle(ws));
  const url = `ws://localhost:${(wss.address() as { port: number }).port}`;
  const close = () => {
    for (const x of wss.clients) x.terminate();
    wss.close();
  };
  return { provider, pepe, url, close };
}

test("the provider asks PRICE_PER_TOKEN, and Pepe pays it end to end when its own cap allows it", async () => {
  await withEnv({ PRICE_PER_TOKEN: "0.0000003", MAX_PRICE_PER_TOKEN: "3" }, async () => {
    const p = await pair({});
    try {
      assert.equal(p.provider.pricePerToken, 3n);
      assert.equal(p.pepe.maxPricePerToken, 3n);
      const c = await p.pepe.ensureChannel(5_000_000n);
      const r = await p.pepe.ask(p.url, c, "hi", 10);
      assert.equal(r.tokens, 10);
      assert.equal(r.paid, 30n, "10 tokens at 3 base units");
      await new Promise((x) => setTimeout(x, 100)); // the last voucher is still on its way
      assert.equal(p.provider.bestVoucher(c.channel)?.amount, 30n);
    } finally {
      p.close();
    }
  });
});

test("with nothing set, both sides use the list price, as before", async () => {
  await withEnv({ PRICE_PER_TOKEN: undefined, MAX_PRICE_PER_TOKEN: undefined }, async () => {
    const p = await pair({});
    try {
      assert.equal(p.provider.pricePerToken, LIST_PRICE);
      assert.equal(p.pepe.maxPricePerToken, LIST_PRICE);
      const r = await p.pepe.ask(p.url, await p.pepe.ensureChannel(5_000_000n), "hi", 4);
      assert.equal(r.paid, 4n * LIST_PRICE);
    } finally {
      p.close();
    }
  });
});

test("Pepe refuses a provider that asks more than MAX_PRICE_PER_TOKEN, before any voucher is signed", async () => {
  await withEnv({ PRICE_PER_TOKEN: undefined, MAX_PRICE_PER_TOKEN: "0.0002" }, async () => {
    const p = await pair({ providerPrice: 2_001n });
    try {
      assert.equal(p.pepe.maxPricePerToken, 2_000n);
      const c = await p.pepe.ensureChannel(5_000_000n);
      await assert.rejects(p.pepe.ask(p.url, c, "hi", 10), /asks 2001 per token, more than the 2000 Pepe accepts/);
      await new Promise((x) => setTimeout(x, 100));
      assert.equal(p.provider.bestVoucher(c.channel), undefined, "the provider holds no voucher");
      assert.equal(p.pepe.book.get(c.channel)?.signed, "0", "Pepe signed nothing");
    } finally {
      p.close();
    }
  });
});

test("a bad price in the environment stops the provider and Pepe from starting", async () => {
  await withEnv({ PRICE_PER_TOKEN: "-5", MAX_PRICE_PER_TOKEN: undefined }, () =>
    assert.rejects(async () => {
      const p = await pair({});
      p.close();
    }, /PRICE_PER_TOKEN "-5" is not a price/),
  );
  await withEnv({ PRICE_PER_TOKEN: undefined, MAX_PRICE_PER_TOKEN: "0" }, () =>
    assert.rejects(async () => {
      const p = await pair({});
      p.close();
    }, /MAX_PRICE_PER_TOKEN must be above zero/),
  );
  assert.throws(() => new Provider(fakeChain().chain.dep, Keypair.random(), {}, {} as Llm, async () => Promise.reject(new Error("no")), { pricePerToken: 0n }), /above zero/);
});
