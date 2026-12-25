/** The landing's Vercel settings, and the parts of web/index.html that go with them. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SITE_HEADERS, vercelConfig } from "../scripts/site-config.mjs";

const page = readFileSync(join(import.meta.dirname, "..", "web", "index.html"), "utf8");

test("no other site can show the landing in a frame, on every path", () => {
  assert.equal(SITE_HEADERS["Content-Security-Policy"], "frame-ancestors 'none'");
  assert.equal(SITE_HEADERS["X-Frame-Options"], "DENY");
  assert.deepEqual(vercelConfig.headers.map((h) => h.source), ["/(.*)"]);
  assert.deepEqual(Object.fromEntries(vercelConfig.headers[0]!.headers.map((h) => [h.key, h.value])), SITE_HEADERS);
});

test("the video's captions are on by default, at the top: the video has its own titles at the bottom", () => {
  assert.match(page, /<track kind="captions" src="\/demo\.vtt" srclang="en" label="English" default>/);
  const script = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!).find((js) => js.includes('"#video track"'));
  assert.ok(script, "the script that moves the captions is in web/index.html");
  const cues: { line: number | string }[] = [];
  let loaded = () => {};
  const track = { track: { cues }, addEventListener: (_t: string, fn: () => void) => { loaded = fn; } };
  new Function("document", script)({ querySelector: () => track });
  cues.push({ line: "auto" }, { line: "auto" });
  loaded();
  assert.deepEqual(cues, [{ line: 0 }, { line: 0 }]);
});

test("the try box calls its 0.25 USDC a soft stop, and the on-chain budget the hard limit", () => {
  assert.match(page, /this box stops at about 0\.25 USDC a day; the on-chain 0\.5 USDC budget is the hard limit/);
  assert.doesNotMatch(page, /capped at 0\.25|once 0\.25 USDC is spent/);
});
