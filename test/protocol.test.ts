/** What Pepe accepts from a provider: the provider is not trusted, so every field is checked. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseProviderMsg } from "../src/lib/protocol.ts";

const ready = { type: "ready", pricePerToken: "1000", creditTokens: 32, model: "qwen", paid: "0" };
const tokens = { type: "tokens", text: "abc", tokens: 1, owed: "1000" };
const done = { type: "done", outputTokens: 1, owed: "1000" };

test("the provider's messages are read as sent", () => {
  assert.deepEqual(parseProviderMsg(JSON.stringify(ready)), ready);
  assert.deepEqual(parseProviderMsg(JSON.stringify(tokens)), tokens);
  assert.deepEqual(parseProviderMsg(JSON.stringify({ ...tokens, text: "" })), { ...tokens, text: "" });
  assert.deepEqual(parseProviderMsg(JSON.stringify(done)), done);
  assert.deepEqual(parseProviderMsg(JSON.stringify({ ...done, finish: "length" })), { ...done, finish: "length" });
  assert.deepEqual(parseProviderMsg(JSON.stringify({ type: "error", reason: "busy" })), { type: "error", reason: "busy" });
  // Amounts up to an i128's 39 digits.
  assert.deepEqual(parseProviderMsg(JSON.stringify({ ...tokens, owed: "9".repeat(39) })), { ...tokens, owed: "9".repeat(39) });
});

test("fields Pepe does not know are dropped, and long labels are cut", () => {
  assert.deepEqual(parseProviderMsg(JSON.stringify({ ...tokens, extra: { a: 1 } })), tokens);
  const r = parseProviderMsg(JSON.stringify({ ...ready, model: "m".repeat(10_000) }));
  assert.equal(r?.type === "ready" && r.model.length, 500);
  const e = parseProviderMsg(JSON.stringify({ type: "error", reason: "x".repeat(10_000) }));
  assert.equal(e?.type === "error" && e.reason.length, 500);
});

test("anything else from the provider is refused", () => {
  const bad: [string, unknown][] = [
    ["not JSON", "{"],
    ["null", null],
    ["a list", [ready]],
    ["a string", "ready"],
    ["a number", 7],
    ["no type", { ...ready, type: undefined }],
    ["an unknown type", { ...ready, type: "voucher" }],
    ["a price in words", { ...ready, pricePerToken: "abc" }],
    ["a price as a number", { ...ready, pricePerToken: 1000 }],
    ["a negative price", { ...ready, pricePerToken: "-1000" }],
    ["a fractional price", { ...ready, pricePerToken: "0.5" }],
    ["a price with a sign", { ...ready, pricePerToken: "+1000" }],
    ["a price in hex", { ...ready, pricePerToken: "0x10" }],
    ["an empty price", { ...ready, pricePerToken: "" }],
    ["a price above an i128", { ...ready, pricePerToken: "1".repeat(40) }],
    ["credit as a string", { ...ready, creditTokens: "32" }],
    ["negative credit", { ...ready, creditTokens: -1 }],
    ["fractional credit", { ...ready, creditTokens: 1.5 }],
    ["no model", { ...ready, model: undefined }],
    ["a model that is not text", { ...ready, model: { name: "x" } }],
    ["no paid amount", { ...ready, paid: undefined }],
    ["a paid amount as a number", { ...ready, paid: 0 }],
    ["text that is not text", { ...tokens, text: 5 }],
    ["no text", { ...tokens, text: undefined }],
    ["a negative token count", { ...tokens, tokens: -1 }],
    ["a token count in words", { ...tokens, tokens: "1" }],
    ["an unsafe token count", { ...tokens, tokens: 2 ** 60 }],
    ["a negative amount owed", { ...tokens, owed: "-1" }],
    ["a fractional amount owed", { ...tokens, owed: "1.5" }],
    ["an amount owed as a number", { ...tokens, owed: 1000 }],
    ["an amount owed in exponent form", { ...tokens, owed: "1e3" }],
    ["an amount owed with spaces", { ...tokens, owed: " 1000" }],
    ["done without the amount owed", { ...done, owed: undefined }],
    ["done with a negative token count", { ...done, outputTokens: -5 }],
    ["done with an unknown finish", { ...done, finish: "tool_calls" }],
    ["an error without a reason", { type: "error" }],
    ["an error whose reason is not text", { type: "error", reason: ["x"] }],
  ];
  for (const [what, m] of bad) {
    const raw = typeof m === "string" && what === "not JSON" ? m : JSON.stringify(m);
    assert.equal(parseProviderMsg(raw), undefined, what);
  }
});
