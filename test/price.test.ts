/** The price per token: the provider's PRICE_PER_TOKEN, Pepe's MAX_PRICE_PER_TOKEN, and a paid answer at each. Runs on the fake chain. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { WebSocketServer } from "ws";
import { Pepe, type SavedChannel } from "../src/agent/pepe.ts";
import { CommitmentSigner, readChannel } from "../src/lib/channel.ts";
import type { Llm } from "../src/lib/llm.ts";
import { depositFromEnv, describePrice, formatPrice, MAX_SANE_PRICE, maxTokensFromEnv, parsePrice, priceFromEnv } from "../src/lib/price.ts";
import { LIST_PRICE } from "../src/lib/protocol.ts";
import { Provider } from "../src/provider/provider.ts";
import { payWithPepe } from "../src/gateway/gateway.ts";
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
  assert.equal(parsePrice("0.01"), MAX_SANE_PRICE);
  assert.equal(parsePrice("100000"), MAX_SANE_PRICE);
  assert.equal(formatPrice(1000n), "0.0001 USDC");
  assert.equal(formatPrice(15_000_000n), "1.5 USDC");
  assert.equal(describePrice(1000n), "1000 base units (0.0001 USDC, $100 per million tokens at 1 USDC = $1)");
  assert.equal(describePrice(2n), "2 base units (0.0000002 USDC, $0.2 per million tokens at 1 USDC = $1)");
  for (const bad of ["", "0", "0.0", "-1", "+1", "1e3", "0x10", "abc", "1.", "0.00000001", "1,000"]) {
    assert.throws(() => parsePrice(bad, "PRICE_PER_TOKEN"), /PRICE_PER_TOKEN/, `"${bad}" should be refused`);
  }
});

test("a price above 0.01 USDC per token is refused: '2.0' is 2 USDC, not 2 base units", () => {
  for (const big of ["2.0", "1.0", ".5", "0.0100001", "100001"]) {
    assert.throws(() => parsePrice(big, "MAX_PRICE_PER_TOKEN"), /above the 0\.01 USDC limit\. A number with a decimal point is USDC/, `"${big}" should be refused`);
  }
  assert.equal(parsePrice("2"), 2n, "a whole number is base units");
});

test("MAX_TOKENS is a whole number of at least 1, DEPOSIT_USDC an amount above zero; unset or empty means the default", async () => {
  for (const [v, n] of [[undefined, 300], ["", 300], ["1", 1], [" 500 ", 500]] as const) {
    await withEnv({ MAX_TOKENS: v }, () => assert.equal(maxTokensFromEnv(), n));
  }
  for (const bad of ["abc", "0", "-1", "1.5", "1e3", "NaN", "Infinity", "9007199254740992"]) {
    await withEnv({ MAX_TOKENS: bad }, () => assert.throws(() => maxTokensFromEnv(), /^Error: MAX_TOKENS ".*" must be a whole number of tokens, at least 1$/, bad));
  }
  for (const [v, n] of [[undefined, 5_000_000n], ["", 5_000_000n], ["0.5", 5_000_000n], [".5", 5_000_000n], ["2", 20_000_000n], ["1.25", 12_500_000n], ["0.0000001", 1n]] as const) {
    await withEnv({ DEPOSIT_USDC: v }, () => assert.equal(depositFromEnv(), n));
  }
  for (const bad of ["abc", "0", "0.0", "-1", ".", "1e3", "0.00000001", "0,5", "Infinity", "1".repeat(13)]) {
    await withEnv({ DEPOSIT_USDC: bad }, () => assert.throws(() => depositFromEnv(), /^Error: DEPOSIT_USDC ".*" must be an amount of USDC above zero/, bad));
  }
});

test("an unset or empty variable means the list price; a bad one stops the start", async () => {
  await withEnv({ PRICE_PER_TOKEN: undefined }, () => assert.equal(priceFromEnv("PRICE_PER_TOKEN"), LIST_PRICE));
  await withEnv({ PRICE_PER_TOKEN: "" }, () => assert.equal(priceFromEnv("PRICE_PER_TOKEN"), LIST_PRICE));
  await withEnv({ PRICE_PER_TOKEN: "0.0000002" }, () => assert.equal(priceFromEnv("PRICE_PER_TOKEN"), 2n));
  await withEnv({ PRICE_PER_TOKEN: "free" }, () => assert.throws(() => priceFromEnv("PRICE_PER_TOKEN"), /PRICE_PER_TOKEN "free" is not a price/));
  await withEnv({ PRICE_PER_TOKEN: "-5" }, () => assert.throws(() => priceFromEnv("PRICE_PER_TOKEN"), /PRICE_PER_TOKEN "-5" is not a price/));
  await withEnv({ MAX_PRICE_PER_TOKEN: "0" }, () => assert.throws(() => priceFromEnv("MAX_PRICE_PER_TOKEN"), /MAX_PRICE_PER_TOKEN must be above zero/));
  assert.throws(() => new Provider(fakeChain().chain.dep, Keypair.random(), {}, {} as Llm, async () => Promise.reject(new Error("no")), { pricePerToken: 0n }), /above zero/);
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
  // What src/provider/server.ts and the Pepe CLIs do at start.
  await withEnv({ PRICE_PER_TOKEN: "0.0000003", MAX_PRICE_PER_TOKEN: "3" }, async () => {
    const p = await pair({ providerPrice: priceFromEnv("PRICE_PER_TOKEN"), pepeMax: priceFromEnv("MAX_PRICE_PER_TOKEN") });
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

test("the Provider and Pepe classes ignore the shell: with nothing passed, both use the list price", async () => {
  // A developer who exported a market price in their shell still gets the list price in every other test.
  await withEnv({ PRICE_PER_TOKEN: "2", MAX_PRICE_PER_TOKEN: "2" }, async () => {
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
  const p = await pair({ providerPrice: 2_001n, pepeMax: parsePrice("0.0002") });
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

test("on a resumed channel, a provider that raises its price above the cap is refused before Pepe pays for a new token", async () => {
  const p = await pair({ providerPrice: 1_000n, pepeMax: 2_000n });
  try {
    const c = await p.pepe.ensureChannel(5_000_000n);
    assert.equal((await p.pepe.ask(p.url, c, "hi", 4)).paid, 4_000n);
    await new Promise((x) => setTimeout(x, 100));
    // The provider now asks more than Pepe's cap. Pepe re-sends its voucher for the 4,000 it already
    // signed (no new money), then refuses on "ready".
    (p.provider as { pricePerToken: bigint }).pricePerToken = 2_001n;
    await assert.rejects(p.pepe.ask(p.url, p.pepe.book.get(c.channel)!, "hi", 4), /asks 2001 per token/);
    await new Promise((x) => setTimeout(x, 100));
    assert.equal(p.pepe.book.get(c.channel)?.signed, "4000", "Pepe signed nothing new");
    assert.equal(p.provider.bestVoucher(c.channel)?.amount, 4_000n, "the provider holds only the old voucher");
  } finally {
    p.close();
  }
});

test("top-ups are sized at the price the provider last asked, not at Pepe's cap", async () => {
  const p = await pair({ providerPrice: 3n, pepeMax: 5_000n });
  try {
    assert.equal(p.pepe.expectedPrice(), 5_000n, "before any answer: the cap");
    await p.pepe.ask(p.url, await p.pepe.ensureChannel(5_000_000n), "hi", 4);
    assert.equal(p.pepe.expectedPrice(), 3n, "after an answer: the price the provider asked");
    assert.equal(p.pepe.expectedPrice("GOTHER"), 5_000n, "another provider: still the cap");
    // The gateway asks ensureChannel for maxTokens at that price.
    const needs: (bigint | undefined)[] = [];
    const c = { channel: "C", provider: "G" } as SavedChannel;
    const fake = {
      expectedPrice: () => p.pepe.expectedPrice(),
      ensureChannel: async (_d: bigint, _p?: string, _l?: unknown, need?: bigint) => {
        needs.push(need);
        return c;
      },
      ask: async () => ({ text: "", tokens: 0, vouchers: 0, paid: 0n, model: "m", finish: "stop" as const }),
    } as unknown as Pepe;
    await payWithPepe(fake, "ws://x", 5_000_000n)([{ role: "user", content: "hi" }], 2_048, () => {}, new AbortController().signal);
    assert.deepEqual(needs, [6_144n], "2,048 tokens at 3, not at 5,000 (which would need 10.24 USDC)");
  } finally {
    p.close();
  }
});
