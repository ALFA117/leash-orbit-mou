/** What the demo page says after a question: when a transaction was made, and what to do when the leash refused. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const page = readFileSync(join(root, "web", "index.html"), "utf8");
const src = page.match(/function askAdvice\([\s\S]*?\n}\n[\s\S]*?const madeTx = .*\n/)?.[0];
assert.ok(src, "askAdvice and madeTx are in web/index.html");
const { askAdvice, madeTx } = new Function(`${src}; return { askAdvice, madeTx };`)() as { askAdvice: (m: string) => string; madeTx: (line: string) => boolean };

test("a spent budget, a spent provider limit and a freeze each say what helps, never to press the button again", () => {
  const cases = [
    ["Blocked by channel-guard #4105 BudgetExceeded", /what is left of today's budget\. The owner can raise the daily limit below\. Today's spend resets at 00:00 UTC/, "limit-form"],
    ["Blocked by channel-guard #4112 ProviderBudgetExceeded", /does not fit in this provider's own daily limit\. The owner can change that limit below: pick Provider A or Provider B first/, "limit-form"],
    ["Blocked by channel-guard #4114 Frozen", /Pepe is frozen\. The owner can unfreeze it/, "freeze"],
  ] as const;
  for (const [message, says, id] of cases) {
    const advice = askAdvice(message);
    assert.match(advice, says);
    assert.doesNotMatch(advice, /try again/i);
    assert.ok(advice.includes(`href="#${id}"`) && page.includes(`id="${id}"`), `${message} links to a control on the page`);
  }
  for (const other of ["Lost the connection to the demo server", "Blocked by channel-guard #4104 ProviderNotApproved"]) assert.equal(askAdvice(other), "Press the button to try again.");
});

test("an answer that opened or topped up its channel does not say that no transaction was made", () => {
  // The lines Pepe logs, read from its source, so a reworded log line fails here.
  const logs = [...readFileSync(join(root, "src", "agent", "pepe.ts"), "utf8").matchAll(/\blog\([`"]([^`"]+)/g)].map((m) => m[1]!);
  assert.deepEqual(logs.filter(madeTx).map((l) => l.split(" with ")[0]), ["opening a channel", "topped the channel up"]);
  assert.match(page, /if \(madeTx\(t\)\) onchain = true;/);
  assert.match(page, /onchain \? "Opening or topping up the channel took a transaction; the answer itself took none\." : "No new transaction\."/);
  assert.doesNotMatch(page, /No transaction needed/);
});
