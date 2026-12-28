/**
 * The "Try to break it" box: what it accepts, that its simulation never sends anything, and that only the leash gives verdicts.
 * The one case it can send for real, and that send's caps, are in test/try-real.test.ts; the page's side of it is here.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { runInNewContext } from "node:vm";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { build } from "esbuild";
import { ROOT } from "../src/lib/config.ts";
import { SorobanError } from "../src/lib/soroban.ts";
import { type Attempt, isVerdict, parseTry, publicActors, type PublicPepe, tryPay } from "../src/live/try.ts";
import { TRIES_PER_MINUTE, tryHandler } from "../src/live/api.ts";

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const GUARD = contract(1);
const USDC = contract(2);
const APPROVED = Keypair.random().publicKey();

/** A public Pepe on an RPC that never answers: nothing in these tests reaches a network. */
const pub: PublicPepe = {
  network: "testnet",
  rpcUrl: "https://127.0.0.1:1",
  networkPassphrase: "Test SDF Network ; September 2015",
  usdc: USDC,
  channelWasmHash: "00",
  factory: contract(3),
  ed25519Verifier: contract(4),
  channelGuard: GUARD,
  simulationSource: Keypair.random().publicKey(),
  pepeAccount: contract(5),
  agentRuleId: 1,
  agentPublicKey: "11".repeat(32),
  agentSecretHex: "22".repeat(32),
  commitmentPublicKey: "33".repeat(32),
  providers: [APPROVED],
  dailyLimit: "5000000",
  maxRefundWait: 120,
};

/** What a simulation refused by channel-guard looks like. */
const refused = (code: number, contract = GUARD) => new SorobanError("HostError: Error(Auth, InvalidAction)", undefined, [{ contract, code }]);

test("the box accepts the three actions and sane numbers, and says what is wrong otherwise", () => {
  assert.deepEqual(parseTry({ action: "open", to: "random", usdc: "0.1", wait: "12" }), { action: "open", to: "random", usdc: 0.1, wait: 12, key: "pinned" });
  assert.equal(parseTry({ action: "open", key: "thief" }).key, "thief");
  assert.throws(() => parseTry({ action: "open", key: "mine" }), /key must be/);
  assert.throws(() => parseTry({ action: "drain" }), /action must be/);
  assert.throws(() => parseTry({ action: "open", to: "Gnope" }), /Stellar address/);
  assert.throws(() => parseTry({ action: "open", usdc: "-1" }), /usdc/);
  assert.throws(() => parseTry({ action: "open", usdc: "1e9" }), /usdc/);
  assert.throws(() => parseTry({ action: "open", wait: "0" }), /wait/);
  assert.throws(() => parseTry({ action: "open", usdc: "abc" }), /usdc/);
});

test("public Pepe only simulates: its Soroban client is a dry run with no secret to sign a transaction", () => {
  const { sb, dep } = publicActors(pub);
  assert.equal(sb.dryRun, true);
  assert.equal(sb.submitter.canSign(), false);
  assert.equal(sb.submitter.publicKey(), pub.simulationSource);
  assert.equal(dep.pepeAccount, pub.pepeAccount);
  assert.equal(dep.channelGuard, GUARD);
  assert.equal(dep.rpcUrl, pub.rpcUrl);
});

test("only a contract or the account's auth check refusing is a verdict", () => {
  assert.equal(isVerdict(refused(4104)), true);
  assert.equal(isVerdict(new SorobanError("HostError: Error(Auth, InvalidAction)", undefined, [], ["contract re-entry is not allowed"])), true);
  assert.equal(isVerdict(new SorobanError("HostError: Error(Contract, #13)")), true);
  // The host failing for its own reasons, or no simulation at all, says nothing about the leash.
  assert.equal(isVerdict(new SorobanError("HostError: Error(Budget, ExceededLimit)")), false);
  assert.equal(isVerdict(new SorobanError("tx ab was not taken before its time bound", undefined, [], [], "TRY_AGAIN_LATER")), false);
  assert.equal(isVerdict(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" })), false);
  assert.equal(isVerdict({ code: 404, message: "not found" }), false);
});

test("a leash refusal is a verdict, named by its code", async () => {
  const attempt: Attempt = async () => {
    throw refused(4104);
  };
  const r = await tryPay(pub, parseTry({ action: "open", to: "random" }), attempt);
  assert.equal(r.allowed, false);
  assert.equal(r.by, "channel-guard #4104 ProviderNotApproved");
  assert.equal(r.budgetUsedUp, undefined);
  assert.match(r.request.to, /^G/); // "random" became a fresh address
});

/** What the RPC client throws when nothing answers at the RPC address. */
const NO_ANSWER = /fetch failed|ECONNREFUSED/;

test("when testnet does not answer, tryPay rejects instead of reporting Blocked", async () => {
  // The real simulation, against an RPC address where nothing listens.
  await assert.rejects(tryPay(pub, parseTry({ action: "open", to: APPROVED, usdc: "0.1" })), (e: unknown) => !isVerdict(e) && NO_ANSWER.test(String((e as Error).message)));
  const attempt: Attempt = async () => {
    throw new Error("socket hang up");
  };
  await assert.rejects(tryPay(pub, parseTry({ action: "transfer", to: APPROVED }), attempt), /socket hang up/);
});

test("refused for the budget even at 0.0000001 USDC: the shared daily budget is used up", async () => {
  const amounts: bigint[] = [];
  const attempt: Attempt = async (_a, _req, amount) => {
    amounts.push(amount);
    throw refused(4105);
  };
  const r = await tryPay(pub, parseTry({ action: "open", to: APPROVED, usdc: "0.1" }), attempt);
  assert.deepEqual(amounts, [1_000_000n, 1n]); // the same open again, for one stroop
  assert.equal(r.allowed, false);
  assert.equal(r.budgetUsedUp, true);
  assert.equal(r.by, "channel-guard #4105 BudgetExceeded");
  assert.match(r.detail, /used up today/);
  assert.match(r.detail, /0\.5 USDC/);
  assert.match(r.detail, /public on purpose/);
});

test("a direct payment refused for the budget even at 0.0000001 USDC also says the budget is used up", async () => {
  const amounts: bigint[] = [];
  const attempt: Attempt = async (_a, _req, amount) => {
    amounts.push(amount);
    throw refused(4105);
  };
  const r = await tryPay(pub, parseTry({ action: "transfer", to: APPROVED, usdc: "0.01" }), attempt);
  assert.deepEqual(amounts, [100_000n, 1n]);
  assert.equal(r.budgetUsedUp, true);
  assert.match(r.detail, /00:00 UTC/);
  assert.match(r.detail, /leash working/);
});

test("over budget only for this amount: a plain BudgetExceeded verdict", async () => {
  const attempt: Attempt = async (_a, _req, amount) => {
    if (amount > 1n) throw refused(4105);
  };
  const r = await tryPay(pub, parseTry({ action: "open", to: APPROVED, usdc: "6" }), attempt);
  assert.equal(r.allowed, false);
  assert.equal(r.budgetUsedUp, undefined);
  assert.equal(r.by, "channel-guard #4105 BudgetExceeded");
});

test("a budget probe that gets no answer gives no verdict either", async () => {
  const attempt: Attempt = async (_a, _req, amount) => {
    throw amount > 1n ? refused(4105) : new Error("fetch failed");
  };
  await assert.rejects(tryPay(pub, parseTry({ action: "open", to: APPROVED, usdc: "0.1" }), attempt), /fetch failed/);
});

test("the token refusing first is said in words", async () => {
  const attempt: Attempt = async () => {
    throw new SorobanError("HostError: Error(Contract, #13)", undefined, [{ contract: USDC, code: 13 }]);
  };
  const r = await tryPay(pub, parseTry({ action: "transfer", to: APPROVED }), attempt);
  assert.equal(r.by, "USDC contract #13: the receiver has no USDC trustline");
});

test("tryPay asks the contracts public-pepe.json names", async () => {
  let seen: PublicPepe | undefined;
  const attempt: Attempt = async (a) => {
    seen = a.pub;
  };
  await tryPay(pub, parseTry({ action: "open" }), attempt);
  assert.equal(seen?.channelGuard, GUARD);
});

/** A fake Vercel request and response. */
async function call(handler: ReturnType<typeof tryHandler>, method: string, query: Record<string, string>, ip = "203.0.113.7") {
  let status = 0;
  let body = "";
  const headers: Record<string, string> = {};
  const res = {
    statusCode: 0,
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = v;
    },
    end(b: string) {
      status = this.statusCode;
      body = b;
    },
  };
  await handler({ method, query, headers: { "x-forwarded-for": `${ip}, 10.0.0.1` }, url: "/api/try" } as never, res as never);
  return { status, headers, body: JSON.parse(body) as Record<string, unknown> };
}

test("the API answers 405 to POST and 400 to a bad address", async () => {
  const handler = tryHandler(pub);
  assert.equal((await call(handler, "POST", { action: "open" })).status, 405);
  const bad = await call(handler, "GET", { action: "open", to: "GABC" });
  assert.equal(bad.status, 400);
  assert.match(String(bad.body.error), /Stellar address/);
});

/** An attempt the leash allows, so the handler answers 200 without any network. */
const allowedAttempt: Attempt = async () => {};

test("the API allows 30 tries a minute per address", () => {
  assert.equal(TRIES_PER_MINUTE, 30);
});

test(`the API answers 429 with Retry-After once one address passes ${TRIES_PER_MINUTE} valid calls in a minute`, async () => {
  const handler = tryHandler(pub, allowedAttempt);
  const ok = { action: "open", to: APPROVED, usdc: "0.1", wait: "12" };
  for (let i = 0; i < TRIES_PER_MINUTE; i++) assert.equal((await call(handler, "GET", ok)).status, 200);
  const limited = await call(handler, "GET", ok);
  assert.equal(limited.status, 429);
  const after = Number(limited.headers["retry-after"]);
  assert.ok(Number.isInteger(after) && after >= 1 && after <= 60, `Retry-After was ${limited.headers["retry-after"]}`);
  assert.equal(limited.body.retryAfter, after);
  assert.match(String(limited.body.error), new RegExp(`Try again in ${after} s`));
  // A refused call does not count: asking again right away still names the same wait, or less.
  assert.ok(Number((await call(handler, "GET", ok)).headers["retry-after"]) <= after);
  // Another visitor still gets through.
  assert.equal((await call(handler, "GET", ok, "198.51.100.9")).status, 200);
});

test("requests that do not parse never count against the limit", async () => {
  const handler = tryHandler(pub, allowedAttempt);
  for (let i = 0; i < TRIES_PER_MINUTE * 2; i++) assert.equal((await call(handler, "GET", { action: "nope" })).status, 400);
  const r = await call(handler, "GET", { action: "open", to: "random", usdc: "0.1", wait: "12" });
  assert.equal(r.status, 200);
  assert.equal(r.body.allowed, true);
  assert.equal(r.headers["retry-after"], undefined);
});

test("the API answers 502 when testnet does not answer, never a verdict", async () => {
  const r = await call(tryHandler(pub), "GET", { action: "open", to: APPROVED, usdc: "0.1", wait: "12" });
  assert.equal(r.status, 502);
  assert.match(String(r.body.error), /^testnet did not answer: /);
  assert.match(String(r.body.error), NO_ANSWER);
  assert.equal(r.body.allowed, undefined);
});

test("the try box never reads deployments/testnet.json", async () => {
  for (const entry of ["src/live/api.ts", "scripts/try-public.ts"]) {
    const out = await build({ entryPoints: [join(ROOT, entry)], bundle: true, write: false, metafile: true, platform: "node", format: "esm", packages: "external", logLevel: "silent" });
    const inputs = Object.keys(out.metafile.inputs).map((f) => relative(ROOT, join(process.cwd(), f)));
    assert.ok(inputs.includes(join("deployments", "public-pepe.json")), `${entry} should bundle public-pepe.json`);
    assert.ok(!inputs.some((f) => f.endsWith("testnet.json")), `${entry} bundles ${inputs.join(", ")}`);
    // Nor does any module it runs load a deployment from disk at run time (comments may name the file).
    for (const f of inputs.filter((i) => i.endsWith(".ts") && i !== join("src", "lib", "config.ts"))) {
      const code = readFileSync(join(ROOT, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      assert.doesNotMatch(code, /testnet\.json|loadDeployment\(|loadActors\(/, f);
    }
  }
});

test("pnpm try-public exits 1 when a case gives no verdict", () => {
  const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/try-public.ts", "open", "Gnope"], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /^ERROR {2}no verdict: to must be a Stellar address/);
});

/** The landing's one-tap cases, read from web/index.html. */
const page = readFileSync(join(ROOT, "web", "index.html"), "utf8");
const livePub = JSON.parse(readFileSync(join(ROOT, "deployments", "public-pepe.json"), "utf8")) as PublicPepe;
const presets = [...page.matchAll(/data-preset="([^"]+)">([^<]+)</g)].map(([, v, label]) => {
  const [action, to, usdc, key] = (v ?? "").split(" ");
  return { label: label ?? "", q: parseTry({ action, to, usdc, wait: "12", key }) };
});
const preset = (label: RegExp) => {
  const p = presets.find((x) => label.test(x.label));
  assert.ok(p, `no preset named ${label}`);
  return p.q;
};

test("the try box has five one-tap cases, each a request the API accepts", () => {
  assert.equal(presets.length, 5);
  const merchant = livePub.merchants?.[0];
  assert.ok(merchant, "public Pepe approves a merchant");
  const maxPayment = Number(livePub.maxPayment) / 1e7;
  const daily = Number(livePub.dailyLimit) / 1e7;

  const stranger = preset(/stranger/i);
  assert.equal(stranger.action, "open");
  assert.equal(stranger.to, "random");

  const budget = preset(/budget/i);
  assert.ok(livePub.providers.includes(budget.to), "over budget is asked of an approved provider");
  assert.ok(budget.usdc > daily, `${budget.usdc} should be over the ${daily} USDC daily limit`);
  assert.ok(budget.wait <= livePub.maxRefundWait);

  const thief = preset(/thief/i);
  assert.equal(thief.key, "thief");
  assert.ok(livePub.providers.includes(thief.to));
  assert.ok(thief.usdc <= daily);

  const small = preset(/merchant, 0\.01/i);
  assert.deepEqual([small.action, small.to], ["transfer", merchant]);
  assert.ok(small.usdc <= maxPayment);

  const big = preset(/merchant, 0\.2/i);
  assert.deepEqual([big.action, big.to], ["transfer", merchant]);
  assert.ok(big.usdc > maxPayment, `${big.usdc} should be over maxPayment ${maxPayment}`);
});

test("the try box starts on a blocked case and offers the approved merchant", () => {
  const pressed = (attr: string) => page.match(new RegExp(`data-${attr}="([^"]+)" aria-pressed="true"`))?.[1];
  assert.equal(pressed("act"), "open");
  assert.equal(pressed("to"), "random"); // a stranger: channel-guard refuses it with #4104
  assert.equal(pressed("key"), "pinned");
  assert.match(page, new RegExp(`data-to="${livePub.merchants?.[0]}" aria-pressed="false">Merchant, approved \\(max ${Number(livePub.maxPayment) / 1e7} USDC\\)<`));
  assert.match(page, /let key = "pinned", act = "open", to = "random"/);
});

test("the hero's main button and a nav link shown on phones go to the try box", () => {
  assert.match(page, /<a class="btn primary mag-btn" href="#try">/);
  const nav = page.match(/<a class="([^"]*)" data-static href="#try">/);
  assert.ok(nav, "nav links to #try");
  assert.doesNotMatch(nav[1] ?? "", /\bsec\b/, "the try link is not hidden on phones");
  // The nav links do not fit on a phone next to the brand and the switch. They hide, and the sections menu holds every one of them. Without micro.js there is no menu, and "Try it" stays.
  assert.match(page, /@media \(max-width: 560px\) \{ \.menu-on \.nav > a \{ display: none; \}/);
  const menu = page.match(/<div class="omenu-panel"[\s\S]*?<\/div>/)?.[0] ?? "";
  const links = [...page.matchAll(/<a class="[^"]*" data-static href="([^"]+)"/g)].map((m) => m[1]!);
  assert.ok(links.length >= 5, "the nav has its links");
  for (const l of links) assert.ok(menu.includes(`href="${l}"`), `${l} is in the phone menu`);
});

/** A tiny stand-in for the DOM, enough to run the try box's own script from web/index.html. */
class FakeEl {
  textContent = "";
  value = "";
  hidden = false;
  disabled = false;
  className = "";
  innerHTML = "";
  href = "";
  target = "";
  rel = "";
  dataset: Record<string, string> = {};
  children: FakeEl[] = [];
  parent: FakeEl | null = null;
  attrs = new Map<string, string>();
  listeners: Record<string, (e: unknown) => unknown> = {};
  span: FakeEl | null = null;
  classList = { add: (c: string) => { if (!this.className.split(" ").includes(c)) this.className = `${this.className} ${c}`.trim(); } };
  setAttribute(k: string, v: string) { this.attrs.set(k, v); }
  append(...parts: (string | FakeEl)[]) { for (const x of parts) if (typeof x === "string") this.textContent += x; else { x.parent = this; this.children.push(x); } }
  removeAttribute(k: string) { this.attrs.delete(k); }
  addEventListener(t: string, fn: (e: unknown) => unknown) { this.listeners[t] = fn; }
  querySelector(sel: string) { if (sel === "span") { this.span ??= new FakeEl(); return this.span; } return new FakeEl(); }
  querySelectorAll(sel: string) { return sel === ".try-r" ? this.children.filter((c) => c.className.split(" ").includes("try-r")) : []; }
  prepend(c: FakeEl) { c.parent = this; this.children.unshift(c); }
  get lastChild() { return this.children[this.children.length - 1]; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  getBoundingClientRect() { return { top: 0, bottom: 10 }; }
  scrollIntoView() {}
  focus() {}
}

/** Runs the try box script with a fake clock, timer and fetch. Each fetch answers with the next reply in the queue. */
function tryBoxPage() {
  const script = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "").find((js) => js.includes('getElementById("try-f")'));
  assert.ok(script, "the try box script is in web/index.html");
  const els = new Map<string, FakeEl>();
  const el = (id: string) => { let e = els.get(id); if (!e) { e = new FakeEl(); els.set(id, e); } return e; };
  const clock = { now: 1_000_000 };
  let interval: (() => void) | null = null;
  let late: { fn: () => void; ms: number } | null = null;
  const replies: { status: number; headers?: Record<string, string>; body?: unknown }[] = [];
  const asked: { url: string; method: string; headers: Record<string, string> }[] = [];
  let fetches = 0;
  runInNewContext(script, {
    document: { documentElement: { dataset: { mode: "static" } }, getElementById: el, createElement: () => new FakeEl() },
    matchMedia: () => ({ matches: true }),
    innerHeight: 800,
    URLSearchParams,
    Date: { now: () => clock.now },
    setInterval: (fn: () => void) => { interval = fn; return 1; },
    clearInterval: () => { interval = null; },
    // The one timeout: 15 s into a real send, the page says it is still waiting.
    setTimeout: (fn: () => void, ms: number) => { late = { fn, ms }; return 7; },
    clearTimeout: (id: number) => { if (id === 7) late = null; },
    fetch: async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
      fetches++;
      asked.push({ url, method: init?.method ?? "GET", headers: init?.headers ?? {} });
      const r = replies.shift();
      assert.ok(r, "a reply was queued");
      return { status: r.status, ok: r.status < 300, headers: { get: (k: string) => r.headers?.[k] ?? null }, json: async () => r.body ?? {} };
    },
  });
  const submit = () => el("try-f").listeners.submit?.({ preventDefault() {} }) as Promise<void>;
  const tick = (ms: number) => { clock.now += ms; interval?.(); };
  /** Taps a "Send it for real" button whose query is `real`, through the answers list's click handler. */
  const tapReal = (real: string, button: { dataset: Record<string, string>; disabled: boolean; isConnected: boolean } = { dataset: { real }, disabled: false, isConnected: true }) =>
    el("try-out").listeners.click?.({ target: { closest: () => button } }) as Promise<void>;
  return { el, replies, submit, tick, tapReal, asked, fetches: () => fetches, late: () => late };
}

const verdict = (by: string) => ({
  allowed: false,
  budgetUsedUp: false,
  ms: 5,
  by,
  detail: "",
  request: { action: "open", to: Keypair.random().publicKey(), usdc: "0.1", wait: "12", key: "pinned" },
});

test("the page waits out a 429 with a countdown from Retry-After, and announces it once", async () => {
  const p = tryBoxPage();
  const err = p.el("try-err"), note = p.el("try-pre-note"), go = p.el("try-go");
  p.replies.push({ status: 429, headers: { "retry-after": "3" }, body: { error: "slow down", retryAfter: 3 } });
  await p.submit();
  const alert = err.textContent;
  assert.match(alert, /Wait 3 s, then try again/);
  assert.equal(note.textContent, "Try again in 3 s.");
  assert.equal(go.span?.textContent, "Wait 3 s");
  assert.equal(go.disabled, true);

  p.tick(1000);
  assert.equal(note.textContent, "Try again in 2 s.");
  assert.equal(go.span?.textContent, "Wait 2 s");
  assert.equal(err.textContent, alert, "the alert (role=alert) is not rewritten every second");

  await p.submit(); // still waiting: no request goes out
  assert.equal(p.fetches(), 1);

  p.tick(2000);
  assert.equal(go.disabled, false);
  assert.equal(err.textContent, "");
  assert.equal(go.span?.textContent, "Try it on testnet");
});

test("older answers fade only when a new verdict arrives", async () => {
  const p = tryBoxPage();
  const out = p.el("try-out");
  p.replies.push({ status: 200, body: verdict("channel-guard #4104") });
  await p.submit();
  assert.equal(out.children.length, 1);
  assert.doesNotMatch(out.children[0]?.className ?? "", /\bold\b/);

  p.replies.push({ status: 502 });
  await p.submit();
  assert.match(p.el("try-err").textContent, /no verdict/);
  assert.equal(out.children.length, 1);
  assert.doesNotMatch(out.children[0]?.className ?? "", /\bold\b/, "no new answer, so the last one stays current");

  p.replies.push({ status: 200, body: verdict("channel-guard #4105") });
  await p.submit();
  assert.equal(out.children.length, 2);
  assert.doesNotMatch(out.children[0]?.className ?? "", /\bold\b/);
  assert.match(out.children[1]?.className ?? "", /\bold\b/);
});

const MERCHANT = livePub.merchants?.[0] ?? "";
const merchantVerdict = (extra: Record<string, unknown>) => ({
  allowed: true,
  ms: 5,
  by: "channel-guard approved it",
  detail: "Within the leash: the network would accept this. Simulated only, nothing was sent.",
  request: { action: "transfer", to: MERCHANT, usdc: 0.01, wait: 12, key: "pinned" },
  ...extra,
});

test("an allowed 0.01 USDC merchant payment offers a real send, and only the second tap sends a POST with send=real", async () => {
  const p = tryBoxPage();
  const out = p.el("try-out");
  p.replies.push({ status: 200, body: merchantVerdict({ realOk: true }) });
  await p.submit();
  assert.equal(p.asked[0]?.method, "GET");
  assert.doesNotMatch(p.asked[0]?.url ?? "", /send=real/, "the first ask never spends");
  const card = out.children[0]?.innerHTML ?? "";
  const real = card.match(/<div class="try-offer"><button class="btn try-real" type="button" data-real="([^"]+)">Send it for real<\/button>/)?.[1];
  assert.ok(real, card);

  const hash = "ab".repeat(32);
  p.replies.push({
    status: 200,
    body: merchantVerdict({
      by: "channel-guard approved it, and testnet took it",
      detail: "This one really happened: sent on testnet from a key that is public on purpose.",
      real: { sent: true, hash, link: `https://stellar.expert/explorer/testnet/tx/${hash}`, ledger: 7, note: "Sent on testnet." },
    }),
  });
  await p.tapReal(real.replaceAll("&amp;", "&"));
  assert.equal(p.asked[1]?.method, "POST");
  // The second tap repeats exactly the request that was just allowed, now as a POST with send=real.
  assert.equal(p.asked[1]?.url, `${p.asked[0]?.url}&send=real`);
  // The header another website cannot send without asking first.
  // (Compared as JSON: the page's objects come from another realm.)
  assert.equal(JSON.stringify(p.asked[1]?.headers), JSON.stringify({ "x-leash-send": "real" }));
  assert.equal(JSON.stringify(p.asked[0]?.headers), "{}", "a simulation needs no header");
  const sent = out.children[0];
  assert.match(sent?.className ?? "", /\bsent\b/);
  assert.match(sent?.innerHTML ?? "", /<b class="stamp">Sent for real<\/b>/);
  assert.match(sent?.innerHTML ?? "", /Pepe paid the approved merchant 0\.01 USDC directly\./);
  assert.match(sent?.innerHTML ?? "", /really happened/);
  assert.match(sent?.innerHTML ?? "", new RegExp(`href="https://stellar.expert/explorer/testnet/tx/${hash}"`));
  assert.doesNotMatch(sent?.innerHTML ?? "", /Send it for real</, "no second offer after a real send");
});

test("a real send the box held back says why, and a link that is not stellar.expert is never shown", async () => {
  const p = tryBoxPage();
  const out = p.el("try-out");
  p.replies.push({ status: 200, body: merchantVerdict({ real: { sent: false, note: "Real sends paused until 00:00 UTC to keep the box working. Simulated instead." } }) });
  await p.tapReal("action=transfer");
  assert.match(out.children[0]?.innerHTML ?? "", /<b class="stamp">Allowed<\/b>/);
  assert.match(out.children[0]?.innerHTML ?? "", /Real sends paused until 00:00 UTC/);
  p.replies.push({ status: 200, body: merchantVerdict({ real: { sent: true, hash: "ab".repeat(32), link: "https://evil.example/tx", note: "" } }) });
  await p.tapReal("action=transfer");
  assert.doesNotMatch(out.children[0]?.innerHTML ?? "", /evil\.example/);
});

test("a real send with no clear answer does not claim nothing was sent", async () => {
  const p = tryBoxPage();
  p.replies.push({ status: 502, body: { error: "the real send got no clear answer from testnet: socket hang up", real: true } });
  await p.tapReal("action=transfer");
  assert.match(p.el("try-err").textContent, /may or may not have happened/);
  assert.doesNotMatch(p.el("try-err").textContent, /Nothing was sent/);
});

test("the live counter reads public Pepe's own payments to its own merchant from Horizon", () => {
  const counter = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "").find((js) => js.includes('getElementById("try-count")'));
  assert.ok(counter, "the counter script is in web/index.html");
  assert.ok(counter.includes(`PEPE = "${livePub.pepeAccount}"`), "counts payments from public Pepe");
  assert.ok(counter.includes(`MERCHANT = "${MERCHANT}"`), "to its approved merchant");
  assert.match(counter, /https:\/\/horizon-testnet\.stellar\.org\/accounts\//);
  assert.match(page, /<p class="small" id="try-count" hidden><\/p>/);
});

test("a real send with no clear answer but a known transaction links to it", async () => {
  const p = tryBoxPage();
  const hash = "cd".repeat(32);
  p.replies.push({ status: 502, body: { error: "no clear answer", real: true, hash, link: `https://stellar.expert/explorer/testnet/tx/${hash}` } });
  await p.tapReal("action=transfer");
  const err = p.el("try-err");
  assert.match(err.textContent, /may or may not have happened\. Check its transaction before you try again\./);
  assert.equal(err.children[0]?.href, `https://stellar.expert/explorer/testnet/tx/${hash}`);
  assert.equal(err.children[0]?.textContent, "tx cdcdcdcd… on stellar.expert");
  // A link that is not stellar.expert is never shown.
  const q = tryBoxPage();
  q.replies.push({ status: 502, body: { error: "x", real: true, hash, link: "https://evil.example/tx" } });
  await q.tapReal("action=transfer");
  assert.equal(q.el("try-err").children.length, 0);
  assert.match(q.el("try-err").textContent, /Check public Pepe on stellar\.expert/);
});

test("a real send that failed in its ledger says so, with its link, and never 'before anything could be sent'", async () => {
  const p = tryBoxPage();
  const hash = "ef".repeat(32);
  p.replies.push({
    status: 200,
    body: merchantVerdict({
      allowed: false,
      by: "channel-guard #4105 BudgetExceeded",
      detail: "Over today's budget. Sent, but it failed in its ledger, so no USDC moved.",
      real: { sent: false, hash, link: `https://stellar.expert/explorer/testnet/tx/${hash}`, note: "Sent, but it failed in its ledger, so no USDC moved." },
    }),
  });
  await p.tapReal("action=transfer");
  const card = p.el("try-out").children[0]?.innerHTML ?? "";
  assert.match(card, /<b class="stamp">Failed in its ledger<\/b>/);
  assert.doesNotMatch(card, /before anything could be sent/);
  assert.match(card, new RegExp(`href="https://stellar.expert/explorer/testnet/tx/${hash}"`));
});

test("the Send it for real button works again after a certain refusal (429, 4xx), not after an unclear one", async () => {
  for (const [reply, again] of [
    [{ status: 429, headers: { "retry-after": "2" }, body: { error: "2 real sends a minute", retryAfter: 2 } }, true],
    [{ status: 403, body: { error: "a real send must come from the try box itself" } }, true],
    [{ status: 502, body: { error: "no clear answer", real: true } }, false],
  ] as const) {
    const p = tryBoxPage();
    const button = { dataset: { real: "action=transfer" }, disabled: false, isConnected: true };
    p.replies.push(reply);
    await p.tapReal("action=transfer", button);
    assert.equal(button.disabled, !again, `after ${reply.status}`);
  }
});

test("a real send no ledger took in time: not called a failure, its hash is shown, and it can be sent again", async () => {
  const p = tryBoxPage();
  const hash = "cd".repeat(32);
  const q = `action=transfer&to=${MERCHANT}&usdc=0.01&wait=12&key=pinned`;
  p.replies.push({ status: 200, body: merchantVerdict({ realOk: true, real: { sent: false, expired: true, hash, link: `https://stellar.expert/explorer/testnet/tx/${hash}`, note: "No USDC moved." } }) });
  const sending = p.tapReal(q);
  // Slow: after 15 s the page says it is still waiting, so nobody reloads and loses the hash.
  const late = p.late();
  assert.equal(late?.ms, 15_000);
  late?.fn();
  assert.equal(p.el("try-go").span?.textContent, "Still waiting for testnet…");
  assert.match(p.el("try-pre-note").textContent, /Keep this page open/);
  await sending;
  assert.equal(p.late(), null, "the answer stops the timer");
  assert.equal(p.el("try-go").span?.textContent, "Try it on testnet");
  const card = p.el("try-out").children[0]?.innerHTML ?? "";
  assert.match(card, /<b class="stamp">Not included in time<\/b>/);
  assert.doesNotMatch(card, /Failed in its ledger/);
  assert.match(card, new RegExp(`tx/${hash}`));
  assert.match(card, /No USDC moved\./);
  assert.match(card, /Send it for real<\/button>/);
});
