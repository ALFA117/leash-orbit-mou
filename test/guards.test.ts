/** Pure decisions behind the demo's safety: who may call the server, when the provider cashes, how errors are named. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { networkInterfaces } from "node:os";
import { join } from "node:path";
import { ROOT, secretsFile } from "../src/lib/config.ts";
import { sameSite } from "../src/lib/same-site.ts";
import { shouldCash } from "../src/provider/provider.ts";
import { ACCOUNT_CODES, explain, GUARD_CODES } from "../src/lib/explain.ts";
import { SorobanError } from "../src/lib/soroban.ts";

test("the demo answers its own page and local tools", () => {
  assert.equal(sameSite({ host: "localhost:8787", origin: "http://localhost:8787" }, 8787), true);
  assert.equal(sameSite({ host: "127.0.0.1:8787" }, 8787), true); // curl, node fetch: no Origin
  // The page's own GET of /api/state: no Origin, from the same origin.
  assert.equal(sameSite({ host: "localhost:8787", "sec-fetch-site": "same-origin" }, 8787), true);
  assert.equal(sameSite({ host: "localhost:8787", "sec-fetch-site": "none" }, 8787), true); // typed in the address bar
});

test("the demo refuses other websites (CSRF)", () => {
  assert.equal(sameSite({ host: "localhost:8787", origin: "https://evil.example" }, 8787), false);
  assert.equal(sameSite({ host: "localhost:8787", origin: "http://localhost:9999" }, 8787), false);
  // <img src="http://localhost:8787/api/state"> on another site: a GET that sends no Origin.
  assert.equal(sameSite({ host: "localhost:8787", "sec-fetch-site": "cross-site" }, 8787), false);
  // Another app on this machine, such as a page on localhost:3000, is "same-site" but not this page.
  assert.equal(sameSite({ host: "localhost:8787", "sec-fetch-site": "same-site" }, 8787), false);
});

test("the demo refuses DNS rebinding (a foreign Host)", () => {
  assert.equal(sameSite({ host: "evil.example:8787" }, 8787), false);
  assert.equal(sameSite({ host: "localhost:1234" }, 8787), false);
  assert.equal(sameSite({}, 8787), false);
});

/** A machine with a LAN address and a link-local IPv6 one, as os.networkInterfaces() reports them. */
const nics = {
  lo0: [{ address: "127.0.0.1", family: "IPv4" }, { address: "::1", family: "IPv6" }],
  en0: [{ address: "192.168.1.20", family: "IPv4" }, { address: "fe80::1c2b:3cff:fe4d:5e6f%en0", family: "IPv6" }],
} as unknown as ReturnType<typeof networkInterfaces>;
const none = { allowedHosts: "", interfaces: nics };

test("bound to 127.0.0.1 (the default), only this machine's own names are answered", () => {
  for (const host of ["localhost:8787", "127.0.0.1:8787", "[::1]:8787"]) assert.equal(sameSite({ host }, 8787, "127.0.0.1", none), true, host);
  // A rebinding page: evil.example now resolves to 127.0.0.1, but the browser still sends its name.
  assert.equal(sameSite({ host: "evil.example:8787" }, 8787, "127.0.0.1", none), false);
  // Bound to loopback, the LAN address cannot reach it, so it is no name of this server.
  assert.equal(sameSite({ host: "192.168.1.20:8787" }, 8787, "127.0.0.1", none), false);
});

test("bound to 0.0.0.0, this machine's addresses are answered and any other name is refused", () => {
  assert.equal(sameSite({ host: "192.168.1.20:8787" }, 8787, "0.0.0.0", none), true); // a phone on the same Wi-Fi
  assert.equal(sameSite({ host: "localhost:8787" }, 8787, "0.0.0.0", none), true);
  assert.equal(sameSite({ host: "[fe80::1c2b:3cff:fe4d:5e6f]:8787" }, 8787, "0.0.0.0", none), true);
  // The hole this closes: bound to all interfaces, a rebinding name used to pass with no Origin.
  assert.equal(sameSite({ host: "demo.lan:8787" }, 8787, "0.0.0.0", none), false);
  assert.equal(sameSite({ host: "rebind.evil.example:8787" }, 8787, "0.0.0.0", none), false);
  assert.equal(sameSite({ host: "192.168.1.20:9999" }, 8787, "0.0.0.0", none), false);
});

test("bound to ::, the same rule holds for IPv6", () => {
  assert.equal(sameSite({ host: "[::1]:8787" }, 8787, "::", none), true);
  assert.equal(sameSite({ host: "192.168.1.20:8787" }, 8787, "::", none), true);
  assert.equal(sameSite({ host: "evil.example:8787" }, 8787, "::", none), false);
});

test("bound to one LAN address, that address is answered as well", () => {
  assert.equal(sameSite({ host: "192.168.1.20:8787" }, 8787, "192.168.1.20", none), true);
  assert.equal(sameSite({ host: "10.0.0.7:8787" }, 8787, "192.168.1.20", none), false);
  assert.equal(sameSite({ host: "[fe80::1]:8787" }, 8787, "fe80::1", none), true);
});

test("a name of this machine is answered once it is in ALLOWED_HOSTS", () => {
  const o = { allowedHosts: "demo.lan, My-Mac.local:8787, [fd00::5]", interfaces: nics };
  assert.equal(sameSite({ host: "demo.lan:8787" }, 8787, "0.0.0.0", o), true);
  assert.equal(sameSite({ host: "my-mac.local:8787" }, 8787, "0.0.0.0", o), true);
  assert.equal(sameSite({ host: "[fd00::5]:8787" }, 8787, "0.0.0.0", o), true);
  assert.equal(sameSite({ host: "demo.lan:9999" }, 8787, "0.0.0.0", o), false);
  assert.equal(sameSite({ host: "other.lan:8787" }, 8787, "0.0.0.0", o), false);
});

test("an allowed Host still needs a matching Origin when one is sent", () => {
  const o = { allowedHosts: "demo.lan", interfaces: nics };
  assert.equal(sameSite({ host: "demo.lan:8787", origin: "http://demo.lan:8787" }, 8787, "0.0.0.0", o), true);
  assert.equal(sameSite({ host: "demo.lan:8787", origin: "https://evil.example" }, 8787, "0.0.0.0", o), false);
  assert.equal(sameSite({ host: "192.168.1.20:8787", origin: "http://localhost:8787" }, 8787, "0.0.0.0", o), false);
  assert.equal(sameSite({ host: "192.168.1.20:8787", origin: "null" }, 8787, "0.0.0.0", o), false);
});

const v = (amount: bigint) => ({ amount });

test("the provider cashes during the waiting period when its voucher pays more", () => {
  assert.equal(shouldCash({ withdrawn: 0n, closeEffectiveAt: 110, balance: 500_000n }, v(120_000n)), true);
});

test("the provider does nothing while the channel is open", () => {
  assert.equal(shouldCash({ withdrawn: 0n, closeEffectiveAt: undefined, balance: 500_000n }, v(120_000n)), false);
});

test("the provider does nothing once the channel is empty", () => {
  assert.equal(shouldCash({ withdrawn: 0n, closeEffectiveAt: 110, balance: 0n }, v(120_000n)), false);
});

test("the provider does not cash twice or without a voucher", () => {
  assert.equal(shouldCash({ withdrawn: 120_000n, closeEffectiveAt: 110, balance: 380_000n }, v(120_000n)), false);
  assert.equal(shouldCash({ withdrawn: 0n, closeEffectiveAt: 110, balance: 500_000n }, undefined), false);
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

test("the v5 refusals have names: the freeze flag and the pinned voucher key", () => {
  const frozen = new SorobanError("HostError: Error(Auth, InvalidAction)", undefined, [{ contract: GUARD, code: 4114 }]);
  assert.equal(explain(frozen, GUARD).by, "channel-guard #4114 Frozen");
  const key = new SorobanError("HostError: Error(Auth, InvalidAction)", undefined, [{ contract: GUARD, code: 4115 }]);
  assert.equal(explain(key, GUARD).by, "channel-guard #4115 CommitmentKeyNotApproved");
});

test("the agent touching its own policy is reported as re-entry", () => {
  const e = new SorobanError("HostError: Error(Context, InvalidAction)", undefined, [], ["contract re-entry is not allowed"]);
  assert.equal(explain(e, GUARD).by, "Soroban host: contract re-entry refused");
});

test("a forged voucher is reported as a failed ed25519 check", () => {
  const e = new SorobanError("HostError: Error(Crypto, InvalidInput)");
  assert.equal(explain(e, GUARD).by, "channel contract: ed25519 voucher check failed");
});

test("every channel-guard error in guard.rs has its name here", () => {
  const rs = readFileSync(join(ROOT, "contracts/channel-guard/src/guard.rs"), "utf8");
  const body = rs.match(/pub enum GuardError \{([^}]*)\}/)?.[1];
  assert.ok(body, "GuardError enum not found in guard.rs");
  const inRust = Object.fromEntries([...body.matchAll(/^\s*(\w+)\s*=\s*(\d+),/gm)].map((m) => [Number(m[2]), m[1]]));
  assert.ok(Object.keys(inRust).length >= 16, "expected at least 16 codes in guard.rs");
  assert.deepEqual({ ...GUARD_CODES }, inRust);
  // And each is what the try box shows.
  for (const [code, name] of Object.entries(inRust)) {
    const e = new SorobanError("HostError: Error(Auth, InvalidAction)", undefined, [{ contract: GUARD, code: Number(code) }]);
    assert.equal(explain(e, GUARD).by, `channel-guard #${code} ${name}`);
  }
});

test("the error table in docs/USE-CHANNEL-GUARD.md lists the same codes and names", () => {
  const md = readFileSync(join(ROOT, "docs/USE-CHANNEL-GUARD.md"), "utf8");
  const rows = Object.fromEntries([...md.matchAll(/^\| (4\d{3}) \| (\w+) \|/gm)].map((m) => [Number(m[1]), m[2]]));
  assert.deepEqual(rows, { ...GUARD_CODES, ...ACCOUNT_CODES });
});

test("a transaction the network refused names its result code", () => {
  const seq = new SorobanError("send failed: txBadSeq", undefined, [], [], "txBadSeq");
  assert.equal(explain(seq, GUARD).by, "Stellar network: txBadSeq");
  assert.match(explain(seq, GUARD).detail, /^send failed: txBadSeq: another transaction from the same fee account/);
  const busy = new SorobanError("tx ab was not taken before its time bound", undefined, [], [], "TRY_AGAIN_LATER");
  assert.match(explain(busy, GUARD).detail, /too busy/);
  const trapped = new SorobanError("tx ab failed: txFailed (invokeHostFunctionTrapped)", "ab", [], [], "txFailed (invokeHostFunctionTrapped)");
  assert.equal(explain(trapped, GUARD).by, "Stellar network: txFailed (invokeHostFunctionTrapped)");
  // A contract's own code still wins over the transaction's.
  const guard = new SorobanError("tx ab failed: txFailed", "ab", [{ contract: GUARD, code: 4114 }], [], "txFailed (invokeHostFunctionTrapped)");
  assert.equal(explain(guard, GUARD).by, "channel-guard #4114 Frozen");
});

test("running Pepe never loads the owner's or the provider's key", () => {
  for (const f of ["src/agent/cli.ts", "src/agent/reclaim-cli.ts", "src/agent/pepe.ts"]) {
    assert.doesNotMatch(readFileSync(join(ROOT, f), "utf8"), /loadActors|OWNER_SECRET/);
  }
  assert.notEqual(secretsFile("agent"), secretsFile("owner"));
});
