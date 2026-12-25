/**
 * What a provider announces in the WebSocket handshake, checked before Pepe locks a deposit, and
 * PROVIDER_ADDRESS, which chooses who is paid. The real Pepe, provider and servers on the fake chain.
 * The hostile cases: a server that lies in the headers must gain nothing over one that sends none.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { type WebSocket, WebSocketServer } from "ws";
import { runAgent } from "../src/agent/agent-run.ts";
import type { Pepe } from "../src/agent/pepe.ts";
import { acceptPayments, createDemo, type DemoProvider } from "../src/demo/app.ts";
import { createGateway, payWithPepe } from "../src/gateway/gateway.ts";
import type { Actors } from "../src/lib/actors.ts";
import { announceHeaders, readAnnouncement } from "../src/lib/announce.ts";
import { checkProvider, providerAddress } from "../src/lib/cli.ts";
import { ROOT } from "../src/lib/config.ts";
import { explain } from "../src/lib/explain.ts";
import { SorobanError } from "../src/lib/soroban.ts";
import { createProviderServer } from "../src/provider/listen.ts";
import { Provider, type ProviderOptions } from "../src/provider/provider.ts";
import { closeAll, words, world } from "./protocol-harness.ts";

const servers: Server[] = [];
after(() => {
  closeAll();
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
});

async function listen(s: Server): Promise<string> {
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `ws://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

/** A server that writes these header lines in its handshake, then hands the socket to `handle`. */
function announcing(lines: string[], handle: (ws: WebSocket) => void): Promise<string> {
  const http = createServer();
  const wss = new WebSocketServer({ server: http });
  wss.on("headers", (h) => void h.push(...lines));
  wss.on("connection", handle);
  return listen(http);
}

type World = ReturnType<typeof world>;
/** Provider B: another key on the same chain. */
const second = (w: World, key: Keypair, options: ProviderOptions = {}) => new Provider(w.dep, key, {}, words(), (c) => w.rpc.read(c), { recheckMs: 1, ...options });
const opens = (w: World) => w.chain.invokes.filter((i) => i.method === "open");
const agent = (url: string, pepe: Pepe, provider?: string) => runAgent({ url, provider, prompt: "hi", maxTokens: 5, deposit: 5_000_000n, pepe: () => pepe, log: () => {}, write: () => {} });
const G = Keypair.random().publicKey();

test("announcements are read strictly: anything malformed is left out, as if it was never sent", () => {
  const said = Object.fromEntries(announceHeaders({ address: G, pricePerToken: 20n, inputPricePerToken: 0n }).map((l) => l.split(": ") as [string, string]));
  assert.deepEqual(readAnnouncement(said), { address: G, price: 20n, inputPrice: 0n });
  const none = { address: undefined, price: undefined, inputPrice: undefined };
  assert.deepEqual(readAnnouncement({}), none);
  for (const bad of ["", "abc", G.slice(1), G.toLowerCase(), `${G}, ${G}`, Keypair.random().secret(), StrKey.encodeContract(Buffer.alloc(32, 1)), "undefined"]) {
    assert.equal(readAnnouncement({ "x-leash-provider": bad }).address, undefined, bad);
  }
  for (const bad of ["", "-1", "1.5", "1e3", "0x10", "20, 30", "9".repeat(40), "NaN"]) {
    assert.deepEqual(readAnnouncement({ "x-leash-price": bad, "x-leash-input-price": bad }), none, bad);
  }
});

test("both servers announce: the standalone one, and the demo's with the provider of each path", async () => {
  const w = world();
  const a = second(w, Keypair.random(), { pricePerToken: 20n, inputPricePerToken: 3n });
  const b = second(w, Keypair.random());
  assert.deepEqual(await checkProvider(await listen(createProviderServer(a))), { address: a.address, price: 20n, inputPrice: 3n });

  const providers = [{ id: "a", label: "a", path: "/", p: a }, { id: "b", label: "b", path: "/b", p: b }] as DemoProvider[];
  const d = createDemo({ a: {} as Actors, pepe: {} as Pepe, providers, port: 0, host: "127.0.0.1", attacks: [], controls: [] });
  acceptPayments(d, providers);
  const url = await listen(d.http);
  for (const [path, p] of [["", a], ["/b", b], ["/none", a], ["//", a]] as const) assert.equal((await checkProvider(url + path)).address, p.address, path);
  w.close();
});

test("a server that announces another provider is refused before any deposit, by the CLI and the gateway", async () => {
  const w = world();
  const pepe = w.pepe();
  const other = second(w, Keypair.random());
  const url = await listen(createProviderServer(other));
  await assert.rejects(agent(url, pepe), (e: Error) => e.message.includes(`is ${other.address}, but Pepe is set to pay ${w.dep.provider}`) && /no channel was opened/.test(e.message));
  const pay = payWithPepe(pepe, url, 5_000_000n, () => {}, checkProvider);
  await assert.rejects(pay([{ role: "user", content: "hi" }], 5, () => {}, new AbortController().signal), /but Pepe is set to pay/);
  assert.equal(w.chain.invokes.length, 0);
  assert.deepEqual(pepe.book.all(), []);
  w.close();
});

test("an announced price above Pepe's caps is refused before any deposit; one at the cap is paid", async () => {
  const w = world();
  const pepe = w.pepe(1_000n);
  const priced = async (o: ProviderOptions) => listen(createProviderServer(new Provider(w.dep, w.key, {}, words(), (c) => w.rpc.read(c), o)));
  await assert.rejects(agent(await priced({ pricePerToken: 1_001n }), pepe), /asks 1001 per token, more than the 1000 Pepe accepts; no channel was opened/);
  await assert.rejects(agent(await priced({ inputPricePerToken: 1n }), pepe), /asks 1 per input token, more than the 0 Pepe accepts; no channel was opened/);
  assert.equal(w.chain.invokes.length, 0);
  // With a channel already open, it is not topped up either.
  const url = await priced({ pricePerToken: 1_000n });
  assert.equal((await agent(url, pepe)).paid, 5_000n);
  const before = w.chain.invokes.length;
  await assert.rejects(runAgent({ url: await priced({ pricePerToken: 1_001n }), prompt: "hi", maxTokens: 9_000, deposit: 5_000_000n, pepe: () => pepe, log: () => {}, write: () => {} }), /more than the 1000/);
  assert.equal(w.chain.invokes.length, before);
  w.close();
});

test("a provider that sends no headers, or malformed ones, works as before", async () => {
  const w = world();
  const { p } = w.provider();
  const pepe = w.pepe();
  for (const lines of [[], ["x-leash-provider: nobody", "x-leash-price: cheap", "x-leash-input-price: -1"], ["x-leash-price: 1", "x-leash-price: 999999"]]) {
    const r = await agent(await announcing(lines, (ws) => p.handle(ws)), pepe);
    assert.equal(r.tokens, 5);
    assert.equal(r.paid, 5_000n);
  }
  assert.equal(opens(w).length, 1);
  assert.equal(opens(w)[0]!.args[4], w.dep.provider);
  w.close();
});

test("hostile: a low price in the headers and a high one in ready is refused, with nothing signed", async () => {
  const w = world();
  const dear = new Provider(w.dep, w.key, {}, words(), (c) => w.rpc.read(c), { pricePerToken: 50_000n });
  const pepe = w.pepe(1_000n);
  const url = await announcing(announceHeaders({ address: w.dep.provider, pricePerToken: 1n, inputPricePerToken: 0n }), (ws) => dear.handle(ws));
  await assert.rejects(agent(url, pepe), /asks 50000 per token, more than the 1000 Pepe accepts$/);
  assert.equal(pepe.current()?.signed, "0");
  assert.equal(pepe.expectedPrice(), 1_000n, "an announced price is never used to size anything");
  w.close();
});

test("hostile: an input price hidden in the headers is refused at ready, with nothing signed", async () => {
  const w = world();
  const sly = new Provider(w.dep, w.key, {}, words(), (c) => w.rpc.read(c), { inputPricePerToken: 5n });
  const pepe = w.pepe();
  const url = await announcing(announceHeaders({ address: w.dep.provider, pricePerToken: 1_000n, inputPricePerToken: 0n }), (ws) => sly.handle(ws));
  await assert.rejects(agent(url, pepe), /asks 5 per input token, more than the 0 Pepe accepts/);
  assert.equal(pepe.current()?.signed, "0");
  w.close();
});

test("hostile: a server that announces the expected address but is not it cannot be paid", async () => {
  const w = world();
  const thief = second(w, Keypair.random());
  const pepe = w.pepe();
  const url = await announcing(announceHeaders({ address: w.dep.provider, pricePerToken: 1_000n, inputPricePerToken: 0n }), (ws) => thief.handle(ws));
  // The channel pays the address Pepe was set to pay, so the thief's own provider code refuses it.
  await assert.rejects(agent(url, pepe), /channel does not pay this provider/);
  assert.deepEqual([...w.chain.channels.values()].map((c) => c.to), [w.dep.provider]);
  assert.equal(pepe.current()?.signed, "0");
  assert.throws(() => pepe.checkAnnounced({ address: thief.address }), /but Pepe is set to pay/);
  w.close();
});

test("PROVIDER_ADDRESS: the CLI and the gateway pay another provider, on its own channel and at its own price", async () => {
  const w = world();
  const b = second(w, Keypair.random(), { pricePerToken: 20n });
  const url = await listen(createProviderServer(b));
  const pepe = w.pepe();
  const r = await agent(url, pepe, b.address);
  assert.equal(r.paid, 100n);
  const [open] = opens(w);
  assert.equal(open?.args[4], b.address);
  assert.equal(pepe.current(), undefined, "no channel to the deployment's provider");
  const c = pepe.current(b.address)!;
  assert.equal(b.bestVoucher(c.channel)?.amount, 100n);

  // The gateway reuses that channel and sizes top-ups by B's last price, not by the default provider's.
  const needs: bigint[] = [];
  const ensure = pepe.ensureChannel.bind(pepe);
  pepe.ensureChannel = (deposit, provider, log, atLeast) => {
    needs.push(atLeast ?? 0n);
    return ensure(deposit, provider, log, atLeast);
  };
  await payWithPepe(pepe, url, 5_000_000n, () => {}, checkProvider, b.address)([{ role: "user", content: "hi" }], 5, () => {}, new AbortController().signal);
  assert.deepEqual(needs, [100n]);
  assert.equal(opens(w).length, 1);
  assert.equal(pepe.current(b.address)?.signed, "200");
  w.close();
});

test("PROVIDER_ADDRESS: one the owner did not approve is still refused by channel-guard (#4104), HTTP 402 from the gateway", async () => {
  const w = world();
  const b = second(w, Keypair.random());
  const url = await listen(createProviderServer(b));
  w.chain.before = (i) => {
    if (i.method === "open" && i.args[4] !== w.dep.provider) throw new SorobanError("HostError: Error(Auth, InvalidAction)", undefined, [{ contract: w.dep.channelGuard, code: 4104 }]);
  };
  const pepe = w.pepe();
  const g = createGateway({
    pay: payWithPepe(pepe, url, 5_000_000n, () => {}, checkProvider, b.address),
    describe: (e) => ({ status: explain(e, w.dep.channelGuard).by.startsWith("channel-guard") ? 402 : 502, message: explain(e, w.dep.channelGuard).by }),
  });
  const base = (await listen(g)).replace("ws:", "http:");
  const res = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) });
  assert.equal(res.status, 402);
  assert.match(((await res.json()) as { error: { message: string } }).error.message, /#4104 ProviderNotApproved/);
  assert.equal(w.chain.channels.size, 0);
  w.close();
});

test("PROVIDER_ADDRESS is checked, optional, and a secret key pasted there is not repeated", async () => {
  assert.equal(providerAddress({}), undefined);
  assert.equal(providerAddress({ PROVIDER_ADDRESS: " " }), undefined);
  assert.equal(providerAddress({ PROVIDER_ADDRESS: ` ${G} ` }), G);
  for (const bad of ["GABC", `${G.slice(0, -1)}${G.endsWith("A") ? "B" : "A"}`, StrKey.encodeContract(Buffer.alloc(32, 1))]) assert.throws(() => providerAddress({ PROVIDER_ADDRESS: bad }), /PROVIDER_ADDRESS is not a valid Stellar address/);
  const secret = Keypair.random().secret();
  for (const script of ["src/agent/cli.ts", "src/gateway/cli.ts"]) {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, LEASH_NETWORK: "announce-test-none", GATEWAY_PORT: "0", PROVIDER_ADDRESS: secret };
    const r = await new Promise<{ code: unknown; out: string }>((resolve) => {
      execFile(process.execPath, ["--import", "tsx", join(ROOT, script), "hi"], { cwd: ROOT, env, timeout: 30_000 }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, out: stdout + stderr }));
    });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /^(agent|gateway): PROVIDER_ADDRESS is not a valid Stellar address \(G\.\.\., 56 characters\)\n/);
    assert.ok(!r.out.includes(secret));
  }
});
