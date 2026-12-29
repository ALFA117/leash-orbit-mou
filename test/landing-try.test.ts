import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

// The fixes that came out of the round 8 user test (docs/evidence/testing/users.md), each with a check that fails
// without it. Sizes, contrast and the real accessibility tree were checked in a browser; this file runs without one.
const page = readFileSync(join(import.meta.dirname, "..", "web", "index.html"), "utf8");
const PROVIDER_A = "GDMBJK5KH3BKN6Q2VNONMEXHOQ5E3SBY5QXNV7YW237QUF7XIPK3ITNQ";
const MERCHANT = "GBTO6E3JVAR3CW6ZAZJTHRILF66WTCNAM3ZUE34YYJIULRVQYZ2NBRRK";
const CONTRACT = "CAH2QQDHBL7TDUMKMBTA5JRBJ53OOFGCTNCXRWUOCYBCA4FUTOKSY3TP";

/** The min, max and required of a number field, read from the HTML and applied the way a browser does. */
function limits(id: string) {
  const tag = page.match(new RegExp(`<input id="${id}"[^>]*>`))?.[0] ?? "";
  const n = (name: string) => Number(tag.match(new RegExp(` ${name}="([^"]+)"`))?.[1] ?? Number.NaN);
  const required = / required /.test(tag);
  return (v: string) => ({ valueMissing: required && v === "", badInput: false, rangeUnderflow: v !== "" && Number(v) < n("min"), rangeOverflow: v !== "" && Number(v) > n("max") });
}

type Active = { el: El | null };
/** Enough of an element for the try box: text, attributes, children, and focus that a disabled element loses. */
class El {
  textContent = "";
  value = "";
  hidden = false;
  className = "";
  innerHTML = "";
  tabIndex = 0;
  isConnected = true;
  dataset: Record<string, string> = {};
  children: El[] = [];
  attrs = new Map<string, string>();
  on: Record<string, (e: unknown) => unknown> = {};
  card: El | null = null;
  limits: ReturnType<typeof limits> | null = null;
  #span: El | null = null;
  #disabled = false;
  constructor(readonly active: Active) {}
  get disabled() { return this.#disabled; }
  set disabled(v: boolean) { this.#disabled = v; if (v && this.active.el === this) this.active.el = null; }
  get validity() { return this.limits?.(this.value); }
  classList = { add: (c: string) => { this.className += ` ${c}`; } };
  setAttribute(k: string, v: string) { this.attrs.set(k, v); }
  removeAttribute(k: string) { this.attrs.delete(k); }
  addEventListener(t: string, fn: (e: unknown) => unknown) { this.on[t] = fn; }
  querySelector(sel: string) { this.#span ??= new El(this.active); return sel === "span" ? this.#span : new El(this.active); }
  querySelectorAll() { return [] as El[]; }
  prepend(c: El) { this.children.unshift(c); }
  closest(sel: string) { return sel === ".try-r" ? this.card : this; }
  getBoundingClientRect() { return { top: 0, bottom: 10 }; }
  scrollIntoView() {}
  focus() { if (!this.#disabled) this.active.el = this; }
}

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };
/** Runs the try box's own script. `hold` keeps a request open until the test lets it go. */
function tryBox() {
  const script = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!).find((js) => js.includes('getElementById("try-f")'));
  assert.ok(script, "the try box script is in web/index.html");
  const active: Active = { el: null }, els = new Map<string, El>(), asked: string[] = [], replies: Reply[] = [];
  const el = (id: string) => { let e = els.get(id); if (!e) { e = new El(active); els.set(id, e); } return e; };
  const clock = { now: 1_000_000 };
  let late: (() => void) | null = null, every: (() => void) | null = null, open: (() => void) | null = null, held = false;
  el("try-usdc").value = "0.1"; el("try-usdc").limits = limits("try-usdc");
  el("try-wait").value = "12"; el("try-wait").limits = limits("try-wait");
  runInNewContext(script, {
    document: { documentElement: { dataset: { mode: "static" } }, getElementById: el, createElement: () => new El(active), get activeElement() { return active.el; } },
    matchMedia: () => ({ matches: true }),
    innerHeight: 800,
    URLSearchParams,
    Date: { now: () => clock.now },
    setInterval: (fn: () => void) => { every = fn; return 1; },
    clearInterval: () => { every = null; },
    setTimeout: (fn: () => void) => { late = fn; return 1; },
    clearTimeout: () => { late = null; },
    fetch: async (url: string) => {
      asked.push(url);
      if (held) await new Promise<void>((r) => { open = r; });
      const r = replies.shift() ?? { body: answer() };
      const status = r.status ?? 200;
      return { status, ok: status < 300, headers: { get: (k: string) => r.headers?.[k] ?? null }, json: async () => r.body ?? {} };
    },
  });
  return {
    el, asked, replies, active,
    submit: () => el("try-f").on.submit!({ preventDefault() {} }) as Promise<void>,
    tapReal: (b: El) => el("try-out").on.click!({ target: { closest: () => b } }) as Promise<void>,
    choose: (act: string) => { const b = new El(active); b.dataset = { act }; el("try-f").on.click!({ target: { closest: () => b } }); },
    hold: () => { held = true; },
    release: () => { held = false; open?.(); },
    slow: () => late?.(),
    pass: (ms: number) => { clock.now += ms; every?.(); },
  };
}
const answer = (extra: Record<string, unknown> = {}) => ({ allowed: false, ms: 42, by: "channel-guard #4104 ProviderNotApproved", detail: "", request: { action: "open", to: PROVIDER_A, usdc: 0.1, wait: 12, key: "pinned" }, ...extra });

test("a font server that never answers cannot blank the page", () => {
  const withoutNoscript = page.replace(/<noscript>[\s\S]*?<\/noscript>/g, "");
  const sheets = [...withoutNoscript.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/g)].map((m) => m[0]);
  assert.equal(sheets.length, 1);
  for (const s of sheets) assert.match(s, /media="print" onload="this\.media='all'"/, "the sheet loads without blocking the first paint");
  assert.match(page, /<noscript><link href="https:\/\/fonts\.googleapis\.com[^>]*><\/noscript>/, "and still applies without JavaScript");
});

test("the scripts in files are only animation: nothing waits for them, and motion.js is looked up when it is needed", () => {
  for (const m of page.matchAll(/<script\b[^>]*\bsrc=[^>]*>/g)) assert.match(m[0], /<script async /, m[0]);
  const src = page.match(/const go = \(el, kf, opt\) => .*;/)?.[0];
  assert.ok(src, "the animation helper is in web/index.html");
  const window: { Motion?: { animate: () => string } } = {};
  const go = runInNewContext(`${src} go`, { window, REDUCE: false }) as (el: object) => unknown;
  assert.equal(go({}), null, "no file yet: no animation and no error");
  window.Motion = { animate: () => "moved" };
  assert.equal(go({}), "moved", "a late file is used");
});

test("the landing tells how to run the attacks in a way that works: run.sh keeps serving, so they need another terminal", () => {
  const run = readFileSync(join(import.meta.dirname, "..", "scripts", "run.sh"), "utf8").trim().split("\n").at(-1);
  assert.match(run!, /^exec /, "run.sh ends by serving the demo");
  assert.doesNotMatch(page, /run\.sh(<\/code>)? *(&amp;&amp;|&&)/);
  assert.match(page, /<code>\.\/scripts\/run\.sh<\/code>, then <code>pnpm attacks<\/code> in another terminal/);
});

test("README and OPERATIONS say run.sh comes before pnpm demo, and name the owner panel as the page does", () => {
  for (const f of ["README.md", "docs/OPERATIONS.md"]) {
    const said = readFileSync(join(import.meta.dirname, "..", f), "utf8").split("\n").filter((l) => /(try it with|start the demo with)[^.]*`(HOST=\S+ )?pnpm demo`/i.test(l));
    assert.equal(said.length, 2, `${f} tells to run pnpm demo twice`);
    for (const l of said) assert.match(l, /After the first `\.\/scripts\/run\.sh`/, `${f}: ${l.slice(0, 80)}`);
  }
  const panel = page.match(/<h2 id="t-owner">([^<]+)</)?.[1];
  assert.ok(readFileSync(join(import.meta.dirname, "..", "docs", "OPERATIONS.md"), "utf8").includes(`On the demo page, "${panel}" changes`));
});

test("the heading over the new pieces claims no more than its text", () => {
  // Tollstream's policy also guards channels that do not exist yet, so "no other policy" would be false in any of these.
  for (const f of ["web/index.html", "README.md", "SUBMISSION.md", "docs/DESIGN.md"]) {
    const text = readFileSync(join(import.meta.dirname, "..", f), "utf8");
    assert.match(text, /github\.com\/CodingRangga22\/tollstream\/blob\/7e9953fb08b45d217f3d071d8a1aab4d1341e7ad\//, `${f} names the other policy`);
    assert.doesNotMatch(text, /no other (smart-account )?policy guards/, f);
  }
  assert.match(page, /<h2 id="t-why">What was missing<\/h2>/);
  assert.match(page.match(/<p class="hard">.*/)?.[0] ?? "", /channel-guard<\/span>, our on-chain rulebook, checks it first/, "the hero says what channel-guard is");
});

test("without JavaScript the attacks, the try box and the cases say what is missing and where the record is", () => {
  const notes = [...page.matchAll(/<noscript><p[^>]*>([\s\S]*?)<\/p><\/noscript>/g)].map((m) => m[1]!);
  assert.equal(notes.length, 3);
  for (const n of notes) assert.match(n, /needs? JavaScript\. .*href="[^"]*\/web\/proof\.json"/);
});

test("older answers keep full contrast: no opacity, and their buttons and links to the cases go", () => {
  const old = page.match(/\.try-r\.old \{([^}]*)\}/)?.[1];
  assert.ok(old);
  assert.doesNotMatch(old, /opacity/);
  assert.match(old, /color: var\(--muted\)/);
  assert.match(page, /querySelectorAll\("\.try-offer, \.try-next"\)\.forEach\(\(o\) => o\.remove\(\)\)/);
});

test("a screen reader hears the new answer only, and that the box is asking", async () => {
  assert.match(page, /<div class="try-out" id="try-out"[^>]*aria-atomic="false">/);
  assert.match(page, /<p class="sr-only" id="try-say" role="status"><\/p>/);
  const p = tryBox();
  p.hold();
  const asking = p.submit();
  assert.equal(p.el("try-say").textContent, "Asking testnet…");
  p.slow();
  assert.match(p.el("try-say").textContent, /Testnet is slow/, "a simulated try says it is slow too");
  assert.match(p.el("try-pre-note").textContent, /Testnet is slow/);
  await p.submit();
  assert.equal(p.asked.length, 1, "a second press while it asks sends nothing");
  p.release();
  await asking;
  assert.equal(p.el("try-say").textContent, "");
});

test("the keyboard focus stays on the button that asked, also through a wait after too many tries", async () => {
  const p = tryBox(), go = p.el("try-go");
  go.focus();
  p.hold();
  const asking = p.submit();
  assert.equal(p.active.el, go, "while it asks");
  assert.equal(go.attrs.get("aria-disabled"), "true");
  p.release();
  await asking;
  assert.equal(p.active.el, go, "after the answer");
  assert.equal(go.attrs.has("aria-disabled"), false);

  p.replies.push({ status: 429, headers: { "retry-after": "2" } });
  await p.submit();
  assert.equal(p.active.el, p.el("try-err"), "on the message while the button is off");
  p.pass(2000);
  assert.equal(p.active.el, go, "and back");
});

test("after a real send the focus goes to its answer; after a refusal, to what can be used next", async () => {
  const button = (p: ReturnType<typeof tryBox>) => { const b = new El(p.active); b.dataset = { real: "action=transfer" }; b.card = new El(p.active); b.focus(); return b; };
  const p = tryBox(), b = button(p);
  p.replies.push({ body: answer({ allowed: true, by: "channel-guard approved it" }) });
  p.hold();
  const sending = p.tapReal(b);
  assert.equal(p.active.el, b.card, "on its own answer while it sends");
  p.release();
  await sending;
  assert.equal(p.active.el, p.el("try-out").children[0]);
  assert.equal(p.active.el?.tabIndex, -1);

  const q = tryBox(), again = button(q);
  q.replies.push({ status: 502, body: { notSent: true } });
  await q.tapReal(again);
  assert.equal(q.active.el, again, "nothing was sent: the button works again");
  const r = tryBox(), unclear = button(r);
  r.replies.push({ status: 502, body: {} });
  await r.tapReal(unclear);
  assert.equal(r.active.el, r.el("try-err"), "it may have been sent: the message, not the button");
});

test("a wrong input is named as on the page, marked, focused, and never sent", async () => {
  const p = tryBox();
  const refused = async (field: string, value: string, says: RegExp) => {
    const f = p.el(field), before = f.value;
    f.value = value;
    await p.submit();
    assert.match(p.el("try-err").textContent, says, `${field} = "${value}"`);
    assert.equal(f.attrs.get("aria-invalid"), "true");
    assert.equal(p.active.el, f);
    f.value = before;
  };
  for (const v of ["", "0", "-5", "2000000", "0.00000001"]) await refused("try-usdc", v, /^Amount: enter a number from 0\.0000001 to 1,000,000 USDC\.$/);
  for (const v of ["", "0", "10000001"]) await refused("try-wait", v, /^Locked for: enter a number of ledgers from 1 to 10,000,000\.$/);
  await refused("try-to", CONTRACT, /^That is a contract address\. .* start with G\.$/);
  await refused("try-to", "hello", /^That is not a Stellar address/);
  assert.equal(p.asked.length, 0);
  await p.submit();
  assert.equal(p.asked.length, 1);
  for (const f of ["try-usdc", "try-wait", "try-to"]) assert.equal(p.el(f).attrs.has("aria-invalid"), false, "the marks go");

  // One wrong letter: only the function can tell, and its parameter name never reaches the page.
  p.replies.push({ status: 400, body: { error: "to must be a Stellar address (G…) or random" } });
  await refused("try-to", `${MERCHANT.slice(0, -1)}L`, /^That address has a typo/);
});

test("the lock time counts only for a channel: hidden, it cannot stop a direct payment", async () => {
  const p = tryBox();
  p.el("try-wait").value = "";
  p.choose("transfer");
  await p.submit();
  assert.equal(p.el("try-err").textContent, "");
  assert.match(p.asked[0]!, /action=transfer&.*wait=12/);
});

test("a refusal by the USDC contract is not stamped Blocked, and each answer leads back to the cases", async () => {
  const p = tryBox();
  p.replies.push({ body: answer({ by: "USDC contract #13: the receiver has no USDC trustline" }) });
  await p.submit();
  const card = p.el("try-out").children[0]!;
  assert.match(card.innerHTML, /<b class="stamp">Refused by USDC<\/b>/);
  assert.match(card.innerHTML, /refused before channel-guard was asked, in 42 ms\. Nothing was sent\./);
  assert.doesNotMatch(card.className, /\bno\b/);
  assert.match(card.innerHTML, /<a class="tx-link" href="#l-pre">Try another case<\/a>/);
  assert.match(page, /<span class="f" id="l-pre">/);
  p.replies.push({ body: answer() });
  await p.submit();
  assert.match(p.el("try-out").children[0]!.innerHTML, /<b class="stamp">Blocked<\/b>/, "channel-guard's refusals still are");
});

test("the demo page shows the server's reason, and blames a stopped server only when nothing answered", async () => {
  const src = page.match(/async function refresh\(\) \{[\s\S]*?\n {2}renderProviders/)?.[0].replace(/\n {2}renderProviders$/, "\n}");
  assert.ok(src, "refresh is in web/index.html");
  const say = async (fetch: () => Promise<unknown>) => {
    const span = { textContent: "" };
    await runInNewContext(`${src} refresh()`, { fetch, prov: "a", stateReq: 0, icon: () => "", setStatus() {}, $: () => ({ querySelector: () => span }) });
    return span.textContent;
  };
  assert.equal(await say(async () => ({ ok: false, status: 500, json: async () => ({ error: "Account not found: GABC" }) })), "Could not read the chain: Account not found: GABC");
  assert.match(await say(async () => ({ ok: false, status: 502, json: async () => { throw new Error("not JSON"); } })), /answered 502/);
  assert.match(await say(async () => { throw new TypeError("fetch failed"); }), /Could not reach the demo server\. Check that it is running/);
});

test("the demo page draws the last state asked for, not a slow answer about the other provider, and clears an old error", async () => {
  const src = page.match(/async function refresh\(\) \{[\s\S]*?\n {2}renderProviders\(s\.providers\);/)?.[0];
  assert.ok(src, "refresh is in web/index.html");
  const drawn: string[] = [], said: string[] = [];
  const ctx = {
    prov: "b", stateReq: 0, icon: () => "", $: (id: string) => id,
    setStatus: (el: string, html: string) => said.push(`${el}:${html}`),
    renderProviders: (p: string) => drawn.push(p),
    fetch: async (u: string) => {
      const p = u.slice(-1);
      await new Promise((r) => setTimeout(r, p === "b" ? 60 : 5));
      return { ok: true, json: async () => ({ providers: p }) };
    },
  };
  await runInNewContext(`${src} }; const slow = refresh(); prov = "a"; Promise.all([slow, refresh()])`, ctx);
  assert.deepEqual(drawn, ["a"]);
  assert.deepEqual(said, ["state-status:"], "a good read clears the error of an earlier one");
});

test("web/micro.js hides no code behind a comment in the middle of a line", () => {
  const js = readFileSync(new URL("../web/micro.js", import.meta.url), "utf8");
  assert.match(js, /^\s*root\.prepend\(shade\); root\.classList\.add\("seg-on"\)/m, "the sliding pill is attached");
  for (const l of js.split("\n")) assert.doesNotMatch(l, /;\s\/\/ .*\);.*\);/, l.slice(0, 120));
});

test("record-proof.mjs refuses to record an attack that never ran", async () => {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url === "/api/attacks" ? [{ id: "x", who: "agent", title: "X" }] : { blocked: false, by: "not run", detail: "timeout", notRun: true }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const before = readFileSync(new URL("../web/proof.json", import.meta.url), "utf8");
  const run = await new Promise<{ code: unknown; out: string }>((done) =>
    execFile(process.execPath, ["scripts/record-proof.mjs"], { cwd: new URL("..", import.meta.url), env: { ...process.env, DEMO_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } }, (e, so, se) => done({ code: e?.code ?? 0, out: so + se })));
  server.close();
  assert.equal(run.code, 1, run.out);
  assert.match(run.out, /x did not run \(not run: timeout\)/);
  assert.equal(readFileSync(new URL("../web/proof.json", import.meta.url), "utf8"), before);
});
