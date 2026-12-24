import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const page = readFileSync(join(ROOT, "web", "index.html"), "utf8");
const REPO = "https://github.com/ALFA117/leash-orbit-mou";

/** GitHub's anchor for a Markdown heading: lower case, punctuation dropped, spaces to hyphens. */
const slug = (h: string) =>
  h
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .replace(/ /g, "-");

const links = [...page.matchAll(/href="(https:\/\/github\.com\/ALFA117\/leash-orbit-mou[^"]*)"/g)].map((m) => m[1]!);

test("every README anchor the landing links to is a README heading", () => {
  const headings = new Set(
    readFileSync(join(ROOT, "README.md"), "utf8")
      .split("\n")
      .filter((l) => /^#{1,6} /.test(l))
      .map((l) => slug(l.replace(/^#+ /, ""))),
  );
  const anchors = links.filter((l) => l.startsWith(REPO + "#")).map((l) => l.slice(REPO.length + 1));
  assert.ok(anchors.length > 0, "the landing links to at least one README section");
  for (const a of anchors) assert.ok(headings.has(a), `README has no heading for #${a}`);
});

test("every repo file the landing links to exists, and line anchors are inside the file", () => {
  const files = links.filter((l) => l.startsWith(REPO + "/blob/main/"));
  assert.ok(files.length > 0);
  for (const l of files) {
    const [path, frag] = l.slice((REPO + "/blob/main/").length).split("#");
    const full = join(ROOT, path!);
    assert.ok(existsSync(full), `${path} is linked from the landing but missing`);
    const lines = frag?.match(/^L(\d+)(?:-L(\d+))?$/);
    if (lines) {
      const count = readFileSync(full, "utf8").split("\n").length;
      assert.ok(Number(lines[2] ?? lines[1]) <= count, `${path}#${frag} is past the end of the file`);
    }
  }
});

test("the guard.rs link points at channel_address, the sum the landing describes", () => {
  const l = links.find((x) => x.includes("/contracts/channel-guard/src/guard.rs#"));
  assert.ok(l, "the landing links to channel_address in guard.rs");
  const [from, to] = l.split("#L")[1]!.split("-L").map(Number);
  const body = readFileSync(join(ROOT, "contracts", "channel-guard", "src", "guard.rs"), "utf8")
    .split("\n")
    .slice(from! - 1, to)
    .join("\n");
  assert.match(body, /pub fn channel_address\(/);
  assert.match(body, /with_address\(factory/);
});

test("the recorded run in web/proof.json has every field the landing reads from it", () => {
  // renderStatic reads p.run as r; a missing array field threw on the hosted page once (r.more), so check them all.
  const proof = JSON.parse(readFileSync(join(ROOT, "web", "proof.json"), "utf8"));
  const start = page.indexOf("const d = p.dep, r = p.run;");
  assert.ok(start > 0, "renderStatic still names the run r");
  const body = page.slice(start, page.indexOf("\n}\n", start));
  const used = new Set([...body.matchAll(/\br\.([A-Za-z]+)\b(?!\s*(\?\?|\?\.))/g)].map((m) => m[1]!));
  assert.ok(used.size > 5, "found the fields renderStatic reads");
  for (const k of used) assert.ok(proof.run[k] !== undefined, `web/proof.json run has no "${k}", which the landing reads`);
});
