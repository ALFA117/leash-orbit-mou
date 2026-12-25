/**
 * One long paid run at a market-like price (testnet): plain questions through the gateway, one at a
 * time, until a token target is reached. Then the provider cashes out once and everything is saved as
 * JSON. The recorded run, and the exact commands, are in docs/evidence/market-run/README.md.
 *
 *   PRICE_PER_TOKEN=20 PORT=8797 pnpm provider
 *   MAX_PRICE_PER_TOKEN=20 DEPOSIT_USDC=0.1 PORT=8797 GATEWAY_PORT=8798 pnpm gateway
 *   pnpm exec tsx scripts/market-run.ts --provider http://127.0.0.1:8797 --gateway http://127.0.0.1:8798
 *
 *   --tokens 45000       stop asking once this many tokens are paid
 *   --max-tokens 500     longest answer
 *   --out FILE           default: market-run.json in LEASH_DATA_DIR; rewritten after every answer
 *   --tokenizer URL      optional, llama.cpp's /tokenize: also counts the answers in the model's own tokens
 *
 * It reads no keys: the gateway pays and the provider cashes. It needs the same LEASH_DATA_DIR as the
 * gateway, to read the open's hash from Pepe's channel book. It starts only with a new gateway and a
 * provider that holds no channel, and stops asking before an answer that could need a top-up. If answers
 * keep failing it stops early, says so in the file, and still cashes what was paid.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { dataDir, loadDeployment } from "../src/lib/config.ts";

const { values: o } = parseArgs({
  options: {
    provider: { type: "string", default: "http://127.0.0.1:8787" },
    gateway: { type: "string", default: "http://127.0.0.1:8788" },
    tokens: { type: "string", default: "45000" },
    "max-tokens": { type: "string", default: "500" },
    out: { type: "string", default: join(dataDir(), "market-run.json") },
    tokenizer: { type: "string" },
  },
});
const HORIZON = "https://horizon-testnet.stellar.org";
const target = Number(o.tokens);
const maxTokens = Number(o["max-tokens"]);
if (![target, maxTokens].every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error("--tokens and --max-tokens must be whole numbers above zero");
/** This many failures in a row end the run. */
const MAX_FAILURES = 5;

const TOPICS = [
  "rainbows", "bread rising", "ocean tides", "bicycle gears", "photosynthesis", "earthquakes", "refrigerators", "honey bees", "the water cycle", "compound interest",
  "vaccines", "volcanoes", "solar panels", "the printing press", "coral reefs", "sleep", "magnets", "river deltas", "public libraries", "composting",
  "lighthouses", "the human heart", "glass making", "bird migration", "elevators", "soap", "time zones", "chess", "desert plants", "bridges",
];
const ASKS = [
  (t: string) => `Explain ${t} to a curious twelve-year-old, step by step.`,
  (t: string) => `What are five common misunderstandings about ${t}, and what is true instead?`,
  (t: string) => `Write a short lesson plan about ${t} for one class.`,
  (t: string) => `Describe the main parts or stages of ${t} and why each one matters.`,
  (t: string) => `What practical things can someone learn from ${t} in daily life?`,
  (t: string) => `Give a clear overview of ${t}, with two examples.`,
];
/** 180 different questions, then they repeat. The kind of question changes every time. */
const question = (i: number) => ASKS[(i + Math.floor(i / TOPICS.length)) % ASKS.length]!(TOPICS[i % TOPICS.length]!);

interface Answer {
  n: number;
  at: string;
  ms: number;
  question: string;
  finish: string;
  tokens: number;
  vouchers: number;
  /** USDC base units (7 decimals). */
  paid: number;
  /** Tokens an earlier answer left unpaid, paid by this one. */
  settled: number;
  modelTokens?: number;
  text: string;
}
interface Tx {
  hash: string;
  at: string;
  ledger: number;
  successful: boolean;
  feeCharged: number;
  source: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const units = (usdc: number) => Math.round(usdc * 1e7);
const sum = (l: number[]) => l.reduce((a, b) => a + b, 0);
async function get<T>(url: string): Promise<T> {
  for (let i = 1; ; i++) {
    const res = await fetch(url).catch((e: unknown) => e as Error);
    if (res instanceof Response && res.ok) return (await res.json()) as T;
    // Horizon can trail the ledger by a few seconds.
    if (i === 6) throw new Error(`${url}: ${res instanceof Response ? res.status : res.message}`);
    await sleep(2_000);
  }
}
type HorizonTx = { hash: string; created_at: string; ledger: number; successful: boolean; fee_charged: string; source_account: string };
const asTx = (t: HorizonTx): Tx => ({ hash: t.hash, at: t.created_at, ledger: t.ledger, successful: t.successful, feeCharged: Number(t.fee_charged), source: t.source_account });
const readTx = async (hash: string) => asTx(await get<HorizonTx>(`${HORIZON}/transactions/${hash}`));
/** Every transaction an account sent since `since`, failed ones included: shows whether there was a third one. */
async function sentBy(account: string, since: string): Promise<Tx[]> {
  const page = await get<{ _embedded: { records: HorizonTx[] } }>(`${HORIZON}/accounts/${account}/transactions?order=desc&limit=100&include_failed=true`);
  return page._embedded.records.map(asTx).filter((t) => t.source === account && t.at >= since).reverse();
}
const channelsNow = () => get<{ channel: string; paid: string; deposited: string }[]>(`${o.provider}/channels`);

if ((await get<{ answers: number }>(`${o.gateway}/leash`)).answers > 0) throw new Error("this gateway has already paid for answers: start a new one");
if ((await channelsNow()).length > 0) throw new Error("the provider already holds a channel: use an empty LEASH_DATA_DIR");

const dep = loadDeployment();
const answers: Answer[] = [];
const failures: { at: string; question: string; error: string }[] = [];
const run: Record<string, unknown> = {
  note: "One paid run on Stellar testnet. Money is in USDC base units (7 decimals), fees in stroops. A paid token is 5 characters of the answer, as the provider counts it.",
  network: "testnet",
  startedAt: new Date().toISOString().replace(/\.\d+/, ""),
  target: { tokens: target, maxTokens },
  deployment: { factory: dep.factory, channelGuard: dep.channelGuard, pepeAccount: dep.pepeAccount, provider: dep.provider, commitmentPublicKey: dep.commitmentPublicKey },
};
const save = () => writeFileSync(o.out, JSON.stringify({ ...run, failures, answers }, null, 1) + "\n");
const total = () => sum(answers.map((a) => a.tokens));

let stopped = "target reached";
for (let i = 0, inARow = 0; total() < target; i++) {
  const [c] = await channelsNow();
  const last = answers.at(-1);
  if (c && last && Number(c.deposited) - Number(c.paid) < (maxTokens * last.paid) / last.tokens) {
    stopped = "the next answer could have needed a top-up";
    break;
  }
  const q = question(i);
  const at = new Date();
  try {
    const res = await fetch(`${o.gateway}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "leash", max_tokens: maxTokens, messages: [{ role: "user", content: q }] }),
    });
    const b = (await res.json()) as {
      model: string;
      choices: { message: { content: string }; finish_reason: string }[];
      usage: { completion_tokens: number };
      leash: { paid_usdc: number; settled_usdc: number; vouchers: number };
      error?: { message: string };
    };
    if (!res.ok) throw new Error(b.error?.message ?? `HTTP ${res.status}`);
    run.model = b.model;
    answers.push({
      n: answers.length + 1,
      at: at.toISOString(),
      ms: Date.now() - at.getTime(),
      question: q,
      finish: b.choices[0]!.finish_reason,
      tokens: b.usage.completion_tokens,
      vouchers: b.leash.vouchers,
      paid: units(b.leash.paid_usdc),
      settled: units(b.leash.settled_usdc),
      text: b.choices[0]!.message.content,
    });
    inARow = 0;
    console.log(`${answers.length} answers, ${total()} tokens`);
  } catch (e) {
    failures.push({ at: at.toISOString(), question: q, error: (e as Error).message });
    console.log(`failed: ${(e as Error).message}`);
    if (++inARow === MAX_FAILURES) {
      stopped = `${MAX_FAILURES} answers in a row failed`;
      break;
    }
    await sleep(5_000);
  }
  save();
}
run.stopped = stopped;
/** What the gateway counted, partly paid answers included. */
run.gateway = await get(`${o.gateway}/leash`);
// The last voucher may still be on its way to the provider.
await sleep(1_000);
const [channel, ...others] = await channelsNow();
if (!channel) throw new Error("nothing was paid, so there is nothing to cash");
if (others.length) console.log(`warning: ${others.length + 1} channels were used; only the first is cashed here`);
run.channel = channel;
save();

if (o.tokenizer) {
  for (const a of answers) {
    const res = await fetch(o.tokenizer, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: a.text }) });
    a.modelTokens = ((await res.json()) as { tokens: unknown[] }).tokens.length;
  }
  save();
}

const closed = await fetch(`${o.provider}/close?channel=${channel.channel}`, { method: "POST" });
if (!closed.ok) throw new Error(`the provider could not close: ${await closed.text()}`);
const closeHash = ((await closed.json()) as { hash: string }).hash;
const book = JSON.parse(readFileSync(join(dataDir(), "pepe-channels.json"), "utf8")) as { channels: Record<string, { openTx?: string }> };
const openHash = book.channels[channel.channel]?.openTx;
if (!openHash) throw new Error(`cashed in ${closeHash}, but Pepe's book has no open hash for ${channel.channel}`);
run.closeTx = closeHash;
run.openTx = openHash;
save();

const open = await readTx(openHash);
const close = await readTx(closeHash);
const since = String(run.startedAt);
const sent = [...(await sentBy(open.source, since)), ...(await sentBy(close.source, since))];
run.transactions = { open, close, others: sent.filter((t) => t.hash !== openHash && t.hash !== closeHash) };
run.summary = {
  answers: answers.length,
  failures: failures.length,
  tokens: total(),
  ...(o.tokenizer ? { modelTokens: sum(answers.map((a) => a.modelTokens ?? 0)) } : {}),
  vouchers: sum(answers.map((a) => a.vouchers)),
  cashed: Number(channel.paid),
  transactions: sent.length,
  fees: sum(sent.map((t) => t.feeCharged)),
};
save();
console.log(JSON.stringify(run.summary, null, 1));
console.log(`open ${openHash}\nclose ${closeHash}\nsaved ${o.out}`);
