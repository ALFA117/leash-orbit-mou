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

test("the video has an English subtitle track that is off by default: the same subtitles are drawn in the picture", () => {
  const video = page.match(/<video[\s\S]*?<\/video>/)![0];
  assert.match(video, /src="\/demo\.mp4"/);
  assert.match(video, /<track kind="subtitles" src="\/demo\.vtt" srclang="en" label="English">/);
  assert.doesNotMatch(video, /<track[^>]*\bdefault\b/, "on by default, the text would show twice");
  assert.match(page, /href="\/demo-uncut-v5\.mp4"/, "the uncut demo stays one click away");
});

test("the try box calls its 0.25 USDC a soft stop, and the on-chain budget the hard limit", () => {
  assert.match(page, /this box stops at about 0\.25 USDC a day; the on-chain 0\.5 USDC budget is the hard limit/);
  assert.doesNotMatch(page, /capped at 0\.25|once 0\.25 USDC is spent/);
});
