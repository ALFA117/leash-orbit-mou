/** Pure decisions behind the demo's safety: who may call the server, when the provider cashes, how errors are named. */
import { restoreList } from "../src/owner/freeze.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ROOT, secretsFile } from "../src/lib/config.ts";
import { sameSite } from "../src/lib/same-site.ts";
import { shouldCash } from "../src/provider/provider.ts";
import { explain } from "../src/lib/explain.ts";
import { SorobanError } from "../src/lib/soroban.ts";

test("the demo answers its own page and local tools", () => {
  assert.equal(sameSite({ host: "localhost:8787", origin: "http://localhost:8787" }, 8787), true);
  assert.equal(sameSite({ host: "127.0.0.1:8787" }, 8787), true); // curl, node fetch: no Origin
  // The page's own EventSource for /api/ask: a GET with no Origin, from the same origin.
  assert.equal(sameSite({ host: "localhost:8787", "sec-fetch-site": "same-origin" }, 8787), true);
  assert.equal(sameSite({ host: "localhost:8787", "sec-fetch-site": "none" }, 8787), true); // typed in the address bar
});

test("the demo refuses other websites (CSRF)", () => {
  assert.equal(sameSite({ host: "localhost:8787", origin: "https://evil.example" }, 8787), false);
  assert.equal(sameSite({ host: "localhost:8787", origin: "http://localhost:9999" }, 8787), false);
  // <img src="http://localhost:8787/api/reclaim"> on another site: a GET that sends no Origin.
  assert.equal(sameSite({ host: "localhost:8787", "sec-fetch-site": "cross-site" }, 8787), false);
  // Another app on this machine, such as a page on localhost:3000, is "same-site" but not this page.
  assert.equal(sameSite({ host: "localhost:8787", "sec-fetch-site": "same-site" }, 8787), false);
});

test("the demo refuses DNS rebinding (a foreign Host)", () => {
  assert.equal(sameSite({ host: "evil.example:8787" }, 8787), false);
  assert.equal(sameSite({ host: "localhost:1234" }, 8787), false);
  assert.equal(sameSite({}, 8787), false);
});

test("bound to another interface on purpose, only the Origin rule applies", () => {
  assert.equal(sameSite({ host: "demo.lan:8787" }, 8787, "0.0.0.0"), true);
  assert.equal(sameSite({ host: "demo.lan:8787", origin: "https://evil.example" }, 8787, "0.0.0.0"), false);
});

const v = (amount: bigint) => ({ amount });

test("the provider cashes during the waiting period when its voucher pays more", () => {
  assert.equal(shouldCash({ withdrawn: 0n, closeEffectiveAt: 110 }, v(120_000n), 100), true);
});

test("the provider does nothing while the channel is open", () => {
  assert.equal(shouldCash({ withdrawn: 0n, closeEffectiveAt: undefined }, v(120_000n), 100), false);
});

test("the provider does nothing once the waiting period is over", () => {
  assert.equal(shouldCash({ withdrawn: 0n, closeEffectiveAt: 110 }, v(120_000n), 110), false);
});

test("the provider does not cash twice or without a voucher", () => {
  assert.equal(shouldCash({ withdrawn: 120_000n, closeEffectiveAt: 110 }, v(120_000n), 100), false);
  assert.equal(shouldCash({ withdrawn: 0n, closeEffectiveAt: 110 }, undefined, 100), false);
});

const GUARD = "CGUARD";

test("a channel-guard error is named by its code", () => {
  const e = new SorobanError("HostError: Error(Auth, InvalidAction)", undefined, [{ contract: GUARD, code: 4105 }]);
  assert.equal(explain(e, GUARD).by, "channel-guard #4105 BudgetExceeded");
});

test("a provider over its own daily limit is named (#4112)", () => {
  const e = new SorobanError("HostError: Error(Auth, InvalidAction)", undefined, [{ contract: GUARD, code: 4112 }]);
  assert.equal(explain(e, GUARD).by, "channel-guard #4112 ProviderBudgetExceeded");
});

test("the agent touching its own policy is reported as re-entry", () => {
  const e = new SorobanError("HostError: Error(Context, InvalidAction)", undefined, [], ["contract re-entry is not allowed"]);
  assert.equal(explain(e, GUARD).by, "Soroban host: contract re-entry refused");
});

test("a forged voucher is reported as a failed ed25519 check", () => {
  const e = new SorobanError("HostError: Error(Crypto, InvalidInput)");
  assert.equal(explain(e, GUARD).by, "channel contract: ed25519 voucher check failed");
});

import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";


test("unfreezing approves again exactly the providers that were approved", () => {
  const saved = { account: "CPEPE", providers: ["GA", "GX"] };
  assert.deepEqual(restoreList(saved, "CPEPE", ["GA", "GB"]), ["GA", "GX"]);
});

test("a list saved for another deployment is ignored when unfreezing", () => {
  const saved = { account: "COLD", providers: ["GEVIL"] };
  assert.deepEqual(restoreList(saved, "CPEPE", ["GA", "GB"]), ["GA", "GB"]);
  assert.deepEqual(restoreList(undefined, "CPEPE", ["GA"]), ["GA"]);
});

test("running Pepe never loads the owner's or the provider's key", () => {
  for (const f of ["src/agent/cli.ts", "src/agent/reclaim-cli.ts", "src/agent/pepe.ts"]) {
    assert.doesNotMatch(readFileSync(join(ROOT, f), "utf8"), /loadActors|OWNER_SECRET/);
  }
  assert.notEqual(secretsFile("agent"), secretsFile("owner"));
});
