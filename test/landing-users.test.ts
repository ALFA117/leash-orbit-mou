import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// What the simulated users of the round 8 test relied on: proof links that match their label, numbers that match the
// recorded run, commands that exist, and markup a keyboard or a screen reader can use. docs/evidence/testing/users.md.
const ROOT = join(import.meta.dirname, "..");
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");
const page = read("web", "index.html");
const markup = page.replace(/<script\b[\s\S]*?<\/script>|<style>[\s\S]*?<\/style>/g, "");
const proof = JSON.parse(read("web", "proof.json"));
const plain = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const span = (id: string) => plain(markup.match(new RegExp(`<(\\w+) id="${id}"[^>]*>([\\s\\S]*?)</\\1>`))?.[2] ?? "");
const attr = (tag: string, name: string) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];

test("a link that shows the start of a hash or an ID opens that same hash or ID", () => {
  let seen = 0;
  for (const m of markup.matchAll(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const start = plain(m[2]!).match(/\b([0-9a-f]{8})…/)?.[1];
    if (!start) continue;
    seen++;
    assert.ok(m[1]!.includes(`/tx/${start}`), `"${plain(m[2]!)}" opens ${m[1]}`);
  }
  for (const f of ["README.md", "SECURITY.md", "docs/OPERATIONS.md", "docs/DESIGN.md", "docs/COSTS.md"]) {
    for (const m of read(f).matchAll(/\[`?([0-9a-f]{8}|[A-Z0-9]{8})…`?\]\(([^)]+)\)/g)) {
      seen++;
      assert.ok(m[2]!.includes(`/${m[1]}`), `${f}: ${m[1]}… opens ${m[2]}`);
    }
  }
  assert.ok(seen > 40, "found the shortened links");
});

test("every ID a visitor can copy is the ID its Open link shows", () => {
  const rows = [...markup.matchAll(/<dd class="id"[^>]*>([^<]+)<\/dd><dd class="act"><button[^>]*data-copy="([^"]+)"[^>]*>Copy<\/button><a href="([^"]+)"/g)];
  assert.equal(rows.length, 4);
  for (const [, shown, copied, href] of rows) {
    assert.equal(copied, shown);
    if (/^C/.test(shown!)) assert.ok(href!.endsWith(`/contract/${shown}`), href);
  }
  const dep = JSON.parse(read("deployments", "testnet.json")), pub = JSON.parse(read("deployments", "public-pepe.json"));
  assert.deepEqual(rows.slice(0, 3).map((r) => r[1]), [dep.channelGuard, dep.pepeAccount, pub.pepeAccount]);
});

test("the numbers in the HTML, seen without JavaScript, are the ones of the recorded run", () => {
  const r = proof.run;
  const blocked = proof.attacks.filter((a: { blocked: boolean }) => a.blocked).length;
  assert.deepEqual(
    ["r-vouchers", "r-txs", "r-tokens", "r-paid", "r-dep", "r-ms", "total-s", "score-s"].map(span),
    [r.vouchers, r.txs.length, r.tokens, r.paidUsdc, r.depositUsdc, r.avgSignMs, proof.attacks.length, blocked].map(String),
  );
  const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  assert.equal(span("atk-date"), day(proof.recordedAt), "the day the attacks were recorded");
  assert.equal(span("r-date"), day(`${r.date}T12:00:00Z`), "the day of the recorded run");
  assert.deepEqual(
    ["s-fz-by", "s-ol-by", "s-rv-by", "s-pl-by", "s-hc-by"].map(span),
    [proof.freeze.openBlockedBy, proof.ownerLimit.agentTried.by, proof.revoke.topUpBlockedBy, proof.providerLimit.blockedOpen.by, proof.hiddenCall.blockedBy],
    "the recorded refusals in the cases",
  );
});

test("the fee cards follow from the stroops and the XLM price the page prints", () => {
  const costs = plain(markup.match(/<div class="costs">[\s\S]*?<p class="note">[\s\S]*?<\/p>/)?.[0] ?? "");
  const num = (re: RegExp) => Number((costs.match(re)?.[1] ?? "NaN").replace(/,/g, ""));
  const cycle = num(/\(([\d,]+) stroops: the recorded v6 open and close/);
  const renew = num(/\(([\d,]+) stroops: that open plus a simulated close/);
  const x402 = num(/\(([\d,]+) stroops, recorded\)/);
  const xlm = num(/XLM at \$([\d.]+)/);
  assert.equal(cycle, Math.round(Number(proof.run.feesXlm) * 1e7), "the cycle is the recorded run");
  const usd = (stroops: number, digits: number) => ((stroops / 1e7) * xlm).toFixed(digits);
  assert.ok(costs.includes(`~$${usd(cycle, 4)} `), "open and close");
  assert.ok(costs.includes(`About $${usd(renew, 2)} `), "the dearest open recorded, and close");
  assert.ok(costs.includes(`~$${usd(x402, 5)} `), "one x402 payment");
  assert.match(costs, new RegExp(` ${Math.ceil(cycle / x402)} paid requests and the channel costs less`));
  assert.ok(Math.abs(num(/About ([\d,]+) with that dearest open/) - renew / x402) < 10, "break-even with the dearest open");
});

test("every pnpm command the landing, README and OPERATIONS name exists", () => {
  const scriptsOf = (dir: string) => JSON.parse(read(`${dir}package.json`)).scripts as Record<string, string>;
  // pnpm's own commands. The docs name `pnpm owner` only to say it is not ours.
  const builtIn = new Set(["install", "exec", "owner"]);
  let seen = 0;
  for (const f of ["web/index.html", "README.md", "docs/OPERATIONS.md"]) {
    for (const m of read(f).matchAll(/(?:`|<code>|&& |amp; |0\.0\.0\.0 )pnpm (run )?([a-z][a-z:-]*)/g)) {
      seen++;
      // `cd interop/x402 && pnpm install && pnpm pay-leashed` runs a script of that folder
      const dir = read(f).slice(0, m.index).match(/`cd ([\w/-]+) &&[^`\n]*$/)?.[1];
      const scripts = scriptsOf(dir ? `${dir}/` : "");
      assert.ok(scripts[m[2]!] || (!m[1] && builtIn.has(m[2]!)), `${f} names pnpm ${m[2]}`);
    }
  }
  assert.ok(seen > 30, `found the commands (${seen})`);
});

test("form fields have labels, buttons a type and a name, and aria references point at real ids", () => {
  const ids = [...markup.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]!);
  assert.equal(new Set(ids).size, ids.length, "no id is used twice");
  for (const m of markup.matchAll(/\saria-(?:labelledby|describedby)="([^"]+)"/g)) {
    for (const id of m[1]!.split(" ")) assert.ok(ids.includes(id), `aria points at #${id}`);
  }
  for (const m of markup.matchAll(/<(?:input|textarea|select)\b[^>]*>/g)) {
    assert.ok(markup.includes(`for="${attr(m[0], "id")}"`), `${m[0]} has a label`);
  }
  for (const m of markup.matchAll(/(<button\b[^>]*>)([\s\S]*?)<\/button>/g)) {
    assert.ok(attr(m[1]!, "type"), `${m[1]} has a type`);
    assert.ok(attr(m[1]!, "aria-label") || plain(m[2]!), `${m[1]} has a name`);
  }
  for (const m of markup.matchAll(/<div class="chips[^"]*"[^>]*>/g)) assert.match(m[0], /role="group" aria-label(ledby)?=/, "each set of chips is a named group");
});

test("headings never skip a level, and every section on the page has a name", () => {
  let last = 0;
  for (const m of markup.matchAll(/<h([1-6])\b/g)) {
    assert.ok(Number(m[1]) <= last + 1, `h${m[1]} after h${last}`);
    last = Number(m[1]);
  }
  for (const m of markup.matchAll(/<section\b[^>]*>/g)) assert.match(m[0], /aria-label(ledby)?="/, m[0]);
});

test("every link that opens a new tab goes over https and keeps this page out of its reach", () => {
  const out = [...markup.matchAll(/<a\b[^>]*target="_blank"[^>]*>/g)];
  assert.ok(out.length > 20);
  for (const m of out) {
    assert.match(m[0], /rel="noopener"/);
    assert.match(m[0], /href="https:\/\//);
  }
});
