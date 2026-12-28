import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The landing's first screens, its copy fixes and its folds, after a fresh-judge test (round 6, issues 5, 6 and 14).
const ROOT = join(import.meta.dirname, "..");
const page = readFileSync(join(ROOT, "web", "index.html"), "utf8");
const pub = JSON.parse(readFileSync(join(ROOT, "deployments", "public-pepe.json"), "utf8")) as { dailyLimit: string };
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

test("the hero says why this is hard, under the subtitle and above the buttons", () => {
  const hero = page.match(/<div class="hero" data-static>([\s\S]*?)<\/div>\n/)?.[1];
  assert.ok(hero, "the hero block is in web/index.html");
  assert.equal([...hero.matchAll(/<span class="l">/g)].length, 2, "the headline is two lines");
  const sub = hero.indexOf('<p class="sub">'), hard = hero.indexOf('<p class="hard">'), row = hero.indexOf('<div class="row">');
  assert.ok(sub > 0 && sub < hard && hard < row, "subtitle, then the why-hard line, then the buttons");
  const line = text(hero.slice(hard, row));
  // Worded like card 1: the address is not known in advance, so no list can hold it.
  for (const w of ["listed in advance", "payment channel", "new address", "channel-guard", "first"]) assert.ok(line.includes(w), `the why-hard line says "${w}"`);
  assert.doesNotMatch(line, /already exist/, "a list can hold an address that does not exist yet");
  assert.ok(line.split(" ").filter(Boolean).length <= 32, "one short line, not a paragraph");
});

test("the budget case names public Pepe's real daily limit, and asks for more than it", () => {
  const daily = Number(pub.dailyLimit) / 1e7;
  const chip = page.match(/data-preset="open \S+ ([\d.]+) pinned">([^<]*budget[^<]*)</);
  assert.ok(chip, "a one-tap case about the budget");
  assert.ok(chip[2]!.includes(`${daily} USDC daily`), `"${chip[2]}" names the ${daily} USDC daily limit`);
  assert.ok(Number(chip[1]) > daily, "the case asks for more than the limit");
  assert.doesNotMatch(page, /Blow the budget/);
});

test("copy the judges tripped on is fixed", () => {
  const all = text(page);
  assert.doesNotMatch(all, /parents/i, "the taxi meter has no unexplained parents");
  assert.equal(all.replace(/Leash Orbit Mou/g, "").match(/\bMou\b/g), null, '"Mou" appears only in the project name');
  assert.doesNotMatch(all, /because it signs with keys/, "the video caption no longer contradicts the try box");
  // Technical words get a plain hint the first time a visitor meets them, before the glossary.
  const idea = text(page.match(/<section class="words" id="idea"[\s\S]*?<\/section>/)?.[0] ?? "");
  assert.match(idea, /vouchers \(signed IOUs/);
  assert.match(idea, /smart account \(a wallet that runs rules\)/);
  // "Send it for real" is live on the hosted page, so nothing may say it comes later.
  assert.match(all, /sent for real, live from this page/);
  assert.doesNotMatch(all, /next deploy|coming soon|not yet live/i);
});

test("the prerequisites match the README: no Rust unless you build from source", () => {
  assert.ok(page.includes("Node 22.12+, pnpm, the Stellar CLI and curl. Rust only with LEASH_BUILD=1, to build from source."));
  assert.doesNotMatch(page, /Rust and the Stellar CLI/);
});

test("every try box hint a control points to exists", () => {
  const ids = [...page.matchAll(/aria-describedby="(h-[a-z]+)[ "]/g)].map((m) => m[1]!);
  assert.deepEqual(ids.sort(), ["h-act", "h-key", "h-wait"]);
  for (const id of ids) assert.match(page, new RegExp(`<p class="hint" id="${id}">[^<]{20,}</p>`), `#${id} is a hint with text`);
  assert.match(page, /#try-count a \{ display: inline-block; padding: 11px 0; margin: -11px 0; \}/, "the live count's inline link has a 44 px tap area");
});

test("folds are open in the HTML, have a summary, and keep #try, #proof and #how outside", () => {
  const folds = [...page.matchAll(/<details class="fold"[^>]*>/g)].map((m) => m[0]);
  assert.ok(folds.length >= 6, "the long developer and cost parts are folded");
  for (const f of folds) {
    assert.match(f, /\bdata-fold\b/);
    assert.match(f, /\bopen\b/, "open without JavaScript");
  }
  assert.equal([...page.matchAll(/<details class="fold"[^>]*><summary>/g)].length, folds.length, "each fold starts with its summary");
  // Which ids sit inside a fold: walk the <details> tags with a stack.
  const inFold = new Map<string, boolean>();
  const stack: boolean[] = [];
  const markup = page.replace(/<script>[\s\S]*?<\/script>|<style>[\s\S]*?<\/style>/g, "");
  for (const m of markup.matchAll(/<details([^>]*)>|<\/details>|\bid="([^"]+)"/g)) {
    if (m[0] === "</details>") stack.pop();
    else if (m[0].startsWith("<details")) {
      stack.push(/\bdata-fold\b/.test(m[1] ?? ""));
      const own = m[1]?.match(/\bid="([^"]+)"/)?.[1];
      if (own) inFold.set(own, stack.includes(true));
    } else if (m[2]) inFold.set(m[2], stack.includes(true));
  }
  assert.equal(stack.length, 0, "every <details> closes");
  for (const id of ["try", "proof", "how", "attacks-s", "who", "video"]) assert.equal(inFold.get(id), false, `#${id} is not inside a fold`);
  assert.equal(inFold.get("costs"), true, "the cost table and comparison are folded");
});

/** A stand-in for the few DOM parts the fold script uses. */
class FakeNode {
  open = true;
  scrolled = 0;
  constructor(
    readonly tagName: string,
    readonly id = "",
    public parentElement: FakeNode | null = null,
  ) {}
  contains(n: FakeNode | null): boolean {
    for (let x = n; x; x = x.parentElement) if (x === this) return true;
    return false;
  }
  scrollIntoView() {
    this.scrolled++;
  }
}

function runFolds(phone: boolean, hash: string) {
  const src = page.match(/<script>\s*\/\/ Phones: close the folds[\s\S]*?<\/script>/)?.[0].replace(/<\/?script>/g, "");
  assert.ok(src, "the fold script is in web/index.html");
  const costs = new FakeNode("DETAILS", "costs"), run = new FakeNode("DETAILS"), cases = new FakeNode("DETAILS", "tx-d");
  cases.open = false;
  const inside = new FakeNode("P", "inside", run), proof = new FakeNode("SECTION", "proof");
  const all = [costs, run, cases, inside, proof];
  const on: Record<string, (() => void)[]> = {};
  const docOn: Record<string, ((e: unknown) => void)[]> = {};
  const media = {
    matches: phone,
    change: null as null | ((e: { matches: boolean }) => void),
    addEventListener(_k: string, f: (e: { matches: boolean }) => void) {
      media.change = f;
    },
  };
  const add = <F>(map: Record<string, F[]>, k: string, f: F) => {
    map[k] = [...(map[k] ?? []), f];
  };
  const document = {
    querySelectorAll: () => [costs, run],
    getElementById: (id: string) => all.find((n) => n.id === id) ?? null,
    addEventListener: (k: string, f: (e: unknown) => void) => add(docOn, k, f),
  };
  const location = { hash };
  const addEventListener = (k: string, f: () => void) => add(on, k, f);
  new Function("matchMedia", "document", "location", "addEventListener", src)(() => media, document, location, addEventListener);
  return { costs, run, cases, inside, proof, on, docOn, media, location };
}

test("on a phone the folds close, but not the one the URL points into; wide screens keep them open", () => {
  const wide = runFolds(false, "");
  assert.deepEqual([wide.costs.open, wide.run.open], [true, true]);

  const phone = runFolds(true, "#inside");
  assert.deepEqual([phone.costs.open, phone.run.open], [false, true], "the fold that holds the target stays open");

  const own = runFolds(true, "#costs");
  assert.equal(own.costs.open, true, "a hash on the fold itself keeps it open");

  // Going back to a wide screen opens every fold, since the summary rows are hidden there.
  const back = runFolds(true, "");
  back.media.change?.({ matches: false });
  assert.deepEqual([back.costs.open, back.run.open], [true, true]);
});

test("a hash or a link into a closed <details> opens it and scrolls there", () => {
  const p = runFolds(true, "");
  assert.equal(p.cases.open, false);
  p.location.hash = "#tx-d";
  for (const f of p.on.hashchange ?? []) f();
  assert.equal(p.cases.open, true, "the hash opened the details it names");
  assert.equal(p.cases.scrolled, 1);

  p.location.hash = "#inside";
  for (const f of p.on.hashchange ?? []) f();
  assert.equal(p.run.open, true, "the hash opened the fold around its target");

  const q = runFolds(true, "");
  const a = { getAttribute: () => "#costs" };
  for (const f of q.docOn.click ?? []) f({ target: { closest: () => a } });
  assert.equal(q.costs.open, true, "a tap on an in-page link opens the fold first, so the browser scrolls to a real box");

  // The recorded run draws lists above the target after the first scroll; land again unless the visitor scrolled.
  const r = runFolds(false, "#proof");
  for (const f of r.docOn["proof-drawn"] ?? []) f({});
  assert.equal(r.proof.scrolled, 1);
  const s = runFolds(false, "#proof");
  for (const f of s.on.wheel ?? []) f();
  for (const f of s.docOn["proof-drawn"] ?? []) f({});
  assert.equal(s.proof.scrolled, 0, "no jump once the visitor has scrolled");
});

test("the three run commands stay visible, and a reload keeps the reader's place", () => {
  const end = page.match(/<section class="end"[\s\S]*?<\/section>/)?.[0] ?? "";
  assert.match(end, /<pre class="code"[^>]*>git clone /);
  assert.doesNotMatch(end, /<details/, "the commands are not behind a tap");
  // The landing re-lands on the URL hash once proof.json is drawn, but not after a reload or back/forward.
  assert.match(page, /getEntriesByType\("navigation"\)\[0\]/);
  assert.match(page, /const restored = !!nav && nav\.type !== "navigate";/);
  assert.match(page, /if \(restored\) \{ if \(savedY > 0\) scrollTo/, "a reload goes back to the saved place, not the hash");
});

test("the hero names who it is for, and the video has a real play button", () => {
  const sub = page.match(/<p class="sub">([^<]+)</)?.[1] ?? "";
  assert.match(sub, /^For teams that run AI agents, and providers that sell answers per token\./);
  const section = page.match(/<section id="video"[\s\S]*?<\/section>/)?.[0] ?? "";
  assert.match(section, /<video controls/, "the native controls stay, for people without JavaScript");
  assert.match(section, /Play the demo/);
  assert.match(section, /video\.play\(\)/, "the button plays the video");
});
