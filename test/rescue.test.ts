/**
 * `pnpm rescue`, against a fake chain where a thief with the agent's key restarts every refund wait:
 * the dry run sends nothing, a run ends with all the money back, and a run cut off after any step is
 * finished by the next one without repeating a step.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Address, Keypair, Networks, SorobanDataBuilder, StrKey, type Transaction, nativeToScVal, type rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { ChannelBook, type SavedChannel } from "../src/agent/book.ts";
import type { Deployment } from "../src/lib/config.ts";
import { closeStart } from "../src/lib/channel.ts";
import { Soroban, SorobanError, type SmartAccountAuth, type TxResult } from "../src/lib/soroban.ts";
import { onlyThisCall, parseRescueArgs, rescue, type RescueActors } from "../src/owner/rescue.ts";
import { fakeChain } from "./fake-chain.ts";

const id = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const CODE = "ab".repeat(32);
const ownerKey = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9));
const OWNER_HEX = Buffer.from(ownerKey.rawPublicKey()).toString("hex");
const AGENT_HEX = Buffer.from(Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8)).rawPublicKey()).toString("hex");
const signer = (hex: string) => ["External", id(90), Buffer.from(hex, "hex")];
const refused = (code: number, contract = "") => new SorobanError(`HostError: Error(Contract, #${code})`, undefined, [{ contract, code }]);
const record = (channel: string, over: Partial<SavedChannel> = {}): SavedChannel => ({ channel, provider: "G", commitmentPublicHex: "", signed: "0", status: "open", createdAt: 1, ...over });

const call = (contract: string, fn: string, sub: xdr.SorobanAuthorizedInvocation[] = [], args: xdr.ScVal[] = []) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args })),
    subInvocations: sub,
  });

/** A channel_approved event, and a getEvents page that ends at the latest ledger. */
const approved = (channel: string) => ({ value: xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("channel"), val: new Address(channel).toScVal() })]) });
const page = (channels: string[], ledger: number, latestLedger: number) => ({ events: channels.map(approved), cursor: `${BigInt(ledger) << 32n}-0`, latestLedger });

/** Pepe's account with its two rules, channel-guard's freeze, and channels that follow the contract's rules on closing. */
function world() {
  const { chain, sb: base, dep } = fakeChain();
  Object.assign(dep, { network: "testnet", channelWasmHash: CODE, ownerRuleId: 0, ownerPublicKey: OWNER_HEX, agentPublicKey: AGENT_HEX });
  const dir = mkdtempSync(join(tmpdir(), "leash-rescue-"));
  const w = {
    chain,
    dep,
    bookFile: join(dir, "pepe-channels.json"),
    lines: [] as string[],
    frozen: false,
    rule: { signers: [signer(AGENT_HEX)] as unknown[], policies: [dep.channelGuard] } as { signers: unknown[]; policies: unknown[] } | undefined,
    /** The account's other rules, by id. */
    more: new Map<number, { signers: unknown[]; policies: unknown[] }>(),
    /** Channels channel-guard's events show, one page of them per 10,000 ledgers. Throws when undefined. */
    events: [[]] as string[][] | undefined,
    /** Runs before each call the owner sends; throw to lose it. */
    onInvoke: (_method: string): void => {},
    code: new Map<string, string>(),
    /** Contracts that ask the signer for one more call inside the one it makes. */
    hidden: new Set<string>(),
    /** Arguments the RPC puts in what the owner is asked to sign, instead of the real ones. */
    swapArgs: undefined as xdr.ScVal[] | undefined,
    /** What took effect on the chain, in order: "method contract". */
    done: [] as string[],
    /** The process is "killed" right after this many calls took effect: then nothing answers any more. */
    dieAfter: Number.POSITIVE_INFINITY,
    /** Runs at each look at the ledger: where the thief plays. */
    onLedger: async () => {},
    o: undefined as unknown as RescueActors,
    channel(n: number, over: Partial<{ to: string; from: string; deposited: bigint; closeAt: number }> = {}) {
      chain.channels.set(id(n), { from: dep.pepeAccount, to: dep.provider, commitmentKey: "00".repeat(32), deposited: 5_000_000n, withdrawn: 0n, refunded: false, ...over });
      return id(n);
    },
    /** The thief calls close_start with the agent's key. */
    thief: (channel: string) => closeStart(w.o.sb as unknown as Soroban, { ...w.o.owner, ruleId: 1 }, channel),
    run: (channels: string[] = []) => rescue(w.o, { bookFile: w.bookFile, channels, out: (l) => void w.lines.push(l), pollMs: 1 }),
    writes: () => w.done.map((d) => d.split(" ")[0]),
  };
  const alive = () => {
    if (w.done.length >= w.dieAfter) throw new Error("killed");
  };
  const invoke = async (contract: string, method: string, args: xdr.ScVal[], auth?: SmartAccountAuth, _extra?: unknown, check?: (e: xdr.SorobanAuthorizationEntry) => void): Promise<TxResult> => {
    alive();
    if (auth?.ruleId === 0) w.onInvoke(method);
    check?.({ rootInvocation: call(contract, method, w.hidden.has(contract) ? [call(dep.usdc, "transfer")] : [], w.swapArgs ?? args) } as xdr.SorobanAuthorizationEntry);
    if (auth && auth.ruleId !== 0 && !(auth.ruleId === 1 ? w.rule : w.more.get(auth.ruleId))) throw refused(3000, dep.pepeAccount);
    const c = chain.channels.get(contract);
    if (method === "set_frozen") {
      if (!w.rule && !w.more.size) throw refused(4100, dep.channelGuard);
      w.frozen = true;
    } else if (method === "remove_context_rule") {
      assert.equal(contract, dep.pepeAccount);
      const n = Number(scValToNative(args[0]!));
      if (n === 1 ? !w.rule : !w.more.has(n)) throw refused(3000, dep.pepeAccount);
      if (n === 1) w.rule = undefined;
      else w.more.delete(n);
    } else if (method === "close_start" && c?.closeAt !== undefined && chain.ledger >= c.closeAt) throw refused(4, contract);
    else if (method === "refund" && (c?.closeAt === undefined || chain.ledger < c.closeAt)) throw refused(c?.closeAt === undefined ? 2 : 3, contract);
    else await base.invoke(contract, method, args, auth);
    if (auth?.ruleId === 0) w.done.push(`${method} ${contract}`);
    alive();
    return { hash: `hash-${method}-${w.done.length}`, ledger: chain.ledger, returnValue: undefined };
  };
  const sb = {
    ...base,
    invoke,
    async read(contract: string, method: string, ...args: xdr.ScVal[]) {
      alive();
      if (method === "get_context_rule") {
        const n = Number(scValToNative(args[0]!));
        const rule = n === 1 ? w.rule : w.more.get(n);
        if (!rule) throw new SorobanError("HostError: Error(Contract, #3000)");
        return rule;
      }
      if (method === "get_context_rules_count") return 1 + (w.rule ? 1 : 0) + w.more.size;
      if (method === "frozen") return w.frozen;
      return base.read(contract, method, ...args);
    },
    server: {
      async getContractData(contract: string) {
        alive();
        const d = await base.server.getContractData(contract);
        (d.val.contractData.val.instance as { executable: unknown }).executable = { type: "contractExecutableWasm", wasmHash: { value: Buffer.from(w.code.get(contract) ?? CODE, "hex") } };
        return d;
      },
      async getLatestLedger() {
        alive();
        await w.onLedger();
        return base.server.getLatestLedger();
      },
      async getHealth() {
        alive();
        if (!w.events) throw new Error("fetch failed");
        return { oldestLedger: 40, latestLedger: 50_000 };
      },
      async getEvents(q: { cursor?: string }) {
        const n = q.cursor ? Number(BigInt(q.cursor.split("-")[0]!) >> 32n) / 10_000 : 0;
        const all = w.events!;
        return page(all[n] ?? [], n + 1 < all.length ? (n + 1) * 10_000 : 50_000, 50_000);
      },
    },
  };
  w.o = {
    dep,
    sb: sb as unknown as RescueActors["sb"],
    owner: { account: dep.pepeAccount, ruleId: 0, signer: { secretHex: "", publicHex: OWNER_HEX, verifier: id(90) } },
    feePayer: ownerKey.publicKey(),
    dryRun: false,
  };
  return w;
}

test("a thief who keeps restarting the wait is locked out, and every channel comes back", async () => {
  const w = world();
  const [a, b] = [w.channel(11), w.channel(12)];
  new ChannelBook(w.bookFile).put(record(a));
  let restarted = 0;
  let stopped = 0;
  // Before the rescue: frozen, and the thief still moves the end of the wait.
  w.frozen = true;
  await w.thief(a);
  const first = w.chain.channels.get(a)!.closeAt!;
  w.chain.ledger += 11;
  await w.thief(a);
  assert.ok(w.chain.channels.get(a)!.closeAt! > first);
  w.frozen = false;
  w.onLedger = async () => {
    await w.thief(a).then(() => restarted++, () => stopped++);
  };
  const r = await w.run([b]);
  assert.deepEqual(r, { refunded: 10_000_000n, problems: [] });
  assert.equal(restarted, 0);
  assert.ok(stopped > 1);
  // The thief started a's close, so only b needs one. The lock-out comes first.
  assert.deepEqual(w.done, [`set_frozen ${w.dep.channelGuard}`, `remove_context_rule ${w.dep.pepeAccount}`, `close_start ${b}`, `refund ${a}`, `refund ${b}`]);
  const saved = new ChannelBook(w.bookFile).all();
  assert.deepEqual(saved.map((c) => [c.channel, c.status, c.refundTx]), [[a, "closed", "hash-refund-4"]], "the named channel is not added to Pepe's book");
  const text = w.lines.join("\n");
  for (const h of ["hash-set_frozen-1", "hash-remove_context_rule-2", "hash-close_start-3", "hash-refund-4", "hash-refund-5"]) assert.ok(text.includes(h), h);
  assert.match(text, /waiting: ledger \d+ of \d+ \(\d+ left, about \d+ s\)/);
  assert.match(text, /Pepe cannot pay any more until the owner installs a new agent rule/);
});

test("cut off after any step, the next run finishes it and repeats nothing", async () => {
  const all = ["set_frozen", "remove_context_rule", "close_start", "close_start", "refund", "refund"];
  for (let n = 1; n <= all.length; n++) {
    const w = world();
    const book = new ChannelBook(w.bookFile);
    book.put(record(w.channel(11)), record(w.channel(12), { createdAt: 2 }));
    w.dieAfter = n;
    await w.run().catch(() => {});
    assert.equal(w.done.length, n);
    w.dieAfter = Number.POSITIVE_INFINITY;
    const r = await w.run();
    assert.deepEqual(r.problems, [], `cut after ${n}`);
    assert.deepEqual(w.writes(), all, `cut after ${n}`);
    assert.ok([...w.chain.channels.values()].every((c) => c.refunded));
    // A third run has nothing left to do.
    assert.deepEqual(await w.run(), { refunded: 0n, problems: [] }, `cut after ${n}`);
    assert.equal(w.done.length, all.length);
  }
});

test("a rule already removed, a close already started and a channel already refunded are fine", async () => {
  const w = world();
  w.rule = undefined;
  const closing = w.channel(11, { closeAt: 110 });
  const over = w.channel(12, { closeAt: 50 });
  w.channel(13, { closeAt: 50 });
  w.chain.channels.get(id(13))!.refunded = true;
  new ChannelBook(w.bookFile).put(record(closing, { status: "closing" }), record(over), record(id(13), { status: "closed" }), record(id(14), { status: "pending" }));
  const r = await w.run();
  assert.deepEqual(r, { refunded: 10_000_000n, problems: [] });
  assert.deepEqual(w.done.sort(), [`refund ${closing}`, `refund ${over}`]);
  assert.match(w.lines.join("\n"), /rule 1 is already gone[\s\S]*2 channel\(s\) held nothing/);
});

test("the provider may cash its last voucher during the wait: the rest is counted, with no refund of ours", async () => {
  const w = world();
  const a = w.channel(11);
  w.onLedger = async () => {
    const c = w.chain.channels.get(a)!;
    Object.assign(c, { withdrawn: 1_000_000n, refunded: true, closeAt: w.chain.ledger });
  };
  assert.deepEqual(await w.run([a]), { refunded: 4_000_000n, problems: [] });
  assert.ok(!w.writes().includes("refund"));
  assert.match(w.lines.join("\n"), /provider cashed 0\.1 USDC/);
});

test("the owner signs for no contract that is not Pepe's channel, and the others still come back", async () => {
  const w = world();
  const good = w.channel(11);
  const fake = w.channel(12);
  w.code.set(fake, "cd".repeat(32));
  const others = w.channel(13, { from: id(77) });
  const r = await w.run([fake, others, good, id(14)]);
  assert.equal(r.refunded, 5_000_000n);
  assert.equal(r.problems.length, 3);
  for (const [c, why] of [[fake, /does not run this deployment's channel code/], [others, /not to Pepe's account/], [id(14), /not found/]] as const) {
    assert.match(r.problems.find((p) => p.startsWith(c)) ?? "", why);
  }
  assert.ok(w.done.every((d) => !d.includes(fake) && !d.includes(others)), w.done.join());
});

test("a hidden call under close_start, refund or remove_context_rule is never signed", async () => {
  for (const closeAt of [undefined, 50]) {
    const w = world();
    const a = w.channel(11, closeAt === undefined ? {} : { closeAt });
    w.hidden.add(a);
    const r = await w.run([a]);
    assert.equal(r.refunded, 0n);
    assert.match(r.problems.join(), /asks the owner to sign more/);
    assert.deepEqual(w.writes(), ["set_frozen", "remove_context_rule"]);
  }
  const w = world();
  w.hidden.add(w.dep.pepeAccount);
  await assert.rejects(w.run(), /asks the owner to sign more/);
  assert.deepEqual(w.writes(), ["set_frozen"]);
});

test("onlyThisCall refuses a call with another one inside it, or another call", () => {
  const check = (rootInvocation: xdr.SorobanAuthorizedInvocation) => onlyThisCall(id(11), "close_start")({ rootInvocation } as xdr.SorobanAuthorizationEntry);
  check(call(id(11), "close_start"));
  assert.throws(() => check(call(id(11), "close_start", [call(id(4), "transfer")])), /asks the owner to sign more/);
  assert.throws(() => check(call(id(4), "transfer")), /asks the owner to sign more/);
  assert.throws(() => check(call(id(12), "close_start")), /asks the owner to sign more/);
});

test("it never removes the owner's rule, or one it does not know", async () => {
  const cases: [string, (w: ReturnType<typeof world>) => void, RegExp][] = [
    ["same id", (w) => Object.assign(w.dep, { agentRuleId: 0 }), /owner's own rule/],
    ["owner's key", (w) => w.rule!.signers.push(signer(OWNER_HEX)), /holds the owner's key/],
    ["stranger", (w) => Object.assign(w.rule!, { signers: [signer("77".repeat(32))], policies: [] }), /neither channel-guard nor the agent's key/],
  ];
  for (const [name, change, why] of cases) {
    const w = world();
    w.channel(11);
    change(w);
    await assert.rejects(w.run([id(11)]), why, name);
    assert.deepEqual(w.done, [], name);
  }
});

test("an agent's rule left with no channel-guard is removed at once, with nothing to freeze", async () => {
  const w = world();
  w.rule!.policies = [];
  const r = await w.run([w.channel(11)]);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(w.writes(), ["remove_context_rule", "close_start", "refund"]);
});

test("a book that cannot be read does not stop the lock-out or the named channels", async () => {
  const w = world();
  writeFileSync(w.bookFile, "{ half a file");
  const r = await w.run([w.channel(11)]);
  assert.equal(r.refunded, 5_000_000n);
  assert.match(r.problems.join(), /book was not read/);
  assert.equal(readFileSync(w.bookFile, "utf8"), "{ half a file");
});

test("the RPC failing for a while during the wait does not end the run", async () => {
  const w = world();
  let fails = 3;
  w.onLedger = async () => {
    if (fails-- > 0) throw new Error("fetch failed");
  };
  assert.deepEqual(await w.run([w.channel(11)]), { refunded: 5_000_000n, problems: [] });
});

test("one lost request does not leave the thief's rule in place", async () => {
  const w = world();
  let fails = 3;
  w.onInvoke = (m) => {
    if (m === "remove_context_rule" && fails-- > 0) throw new Error("fetch failed");
  };
  assert.deepEqual(await w.run([w.channel(11)]), { refunded: 5_000_000n, problems: [] });
  assert.deepEqual(w.writes(), ["set_frozen", "remove_context_rule", "close_start", "refund"]);

  const down = world();
  down.onInvoke = () => {
    throw new Error("fetch failed");
  };
  await assert.rejects(down.run([down.channel(11)]), /fetch failed/);
  assert.match(down.lines.at(-1)!, /rule 1 was NOT removed/);
});

test("an RPC that swaps the arguments gets no signature: the owner's own rule stays", async () => {
  const w = world();
  w.swapArgs = [xdr.ScVal.scvU32(0)];
  await assert.rejects(w.run(), /asks the owner to sign more than remove_context_rule/);
  assert.deepEqual(w.done, []);
});

test("channels only channel-guard's events show are taken back too", async () => {
  const w = world();
  const [mine, thiefs, late] = [w.channel(11), w.channel(12), w.channel(13)];
  new ChannelBook(w.bookFile).put(record(mine));
  // An empty page in the middle is not the end.
  w.events = [[mine, thiefs], [], [late, thiefs]];
  assert.deepEqual(await w.run(), { refunded: 15_000_000n, problems: [] });
  assert.match(w.lines.join("\n"), /events since ledger 50 show 2 more channel\(s\)/);
});

test("events that cannot be read stop nothing, and the owner is told", async () => {
  const w = world();
  w.events = undefined;
  assert.deepEqual(await w.run([w.channel(11)]), { refunded: 5_000_000n, problems: [] });
  assert.match(w.lines.join("\n"), /events were not read \(fetch failed\)/);
});

test("the stolen key on another rule: the owner is told, and the run ends although the thief restarts every wait", async () => {
  const w = world();
  w.more.set(2, { signers: [signer(AGENT_HEX)], policies: [w.dep.channelGuard] });
  w.more.set(4, { signers: [signer("77".repeat(32))], policies: [w.dep.channelGuard] });
  const a = w.channel(11);
  w.onLedger = async () => {
    await closeStart(w.o.sb as unknown as Soroban, { ...w.o.owner, ruleId: 2 }, a).catch(() => {});
  };
  const r = await w.run([a]);
  assert.equal(r.refunded, 0n);
  assert.match(r.problems.join("\n"), /rule 2 of the account holds the agent's key too[\s\S]*somebody keeps starting its wait again/);
  assert.match(w.lines.join("\n"), /also has rule 4, which this command does not touch/);
  // What it tells the owner to do works.
  w.dep.agentRuleId = 2;
  assert.deepEqual(await w.run([a]), { refunded: 5_000_000n, problems: [] });
});

test("its own close_start is never repeated while the RPC is behind", async () => {
  const w = world();
  const a = w.channel(11);
  const read = w.o.sb.server.getContractData.bind(w.o.sb.server);
  let behind = 2;
  Object.assign(w.o.sb.server, {
    async getContractData(c: string) {
      const real = w.chain.channels.get(c)!;
      if (real.closeAt === undefined || behind-- <= 0) return read(c, xdr.ScVal.scvLedgerKeyContractInstance());
      const { closeAt } = real;
      real.closeAt = undefined;
      try {
        return await read(c, xdr.ScVal.scvLedgerKeyContractInstance());
      } finally {
        real.closeAt = closeAt;
      }
    },
  });
  assert.deepEqual(await w.run([a]), { refunded: 5_000_000n, problems: [] });
  assert.deepEqual(w.writes(), ["set_frozen", "remove_context_rule", "close_start", "refund"]);
});

test("the command line takes channel ids and --yes, and nothing else", () => {
  assert.deepEqual(parseRescueArgs([]), { yes: false, channels: [] });
  assert.deepEqual(parseRescueArgs([id(1), "--yes", id(1)]), { yes: true, channels: [id(1)] });
  for (const bad of [["-y"], ["yes"], ["--yess"], [ownerKey.publicKey()], ["--yes", "--dry-run"]]) assert.throws(() => parseRescueArgs(bad), Error, bad.join(" "));
});

test("the dry run, with the real client on a fake RPC, sends nothing, changes no file and says what it would do", async () => {
  const w = world();
  const a = w.channel(11);
  const b = w.channel(12, { closeAt: 5_000 });
  // An old book, which Pepe itself would rewrite when it reads it.
  const old = JSON.stringify({ G: { channel: a, provider: "G", signed: "0" } });
  writeFileSync(w.bookFile, old);
  const signed: string[] = [];
  let sent = 0;
  const u32 = xdr.ScVal.scvU32;
  const sym = xdr.ScVal.scvSymbol;
  const entry = (k: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: sym(k), val });
  const rule = xdr.ScVal.scvMap([
    entry("policies", xdr.ScVal.scvVec([new Address(w.dep.channelGuard).toScVal()])),
    entry("signers", xdr.ScVal.scvVec([xdr.ScVal.scvVec([sym("External"), new Address(id(90)).toScVal(), xdr.ScVal.scvBytes(Buffer.from(AGENT_HEX, "hex"))])])),
  ]);
  const server = {
    getContractData: (c: string) => w.o.sb.server.getContractData(c, xdr.ScVal.scvLedgerKeyContractInstance()),
    getLedgerEntries: async () => ({ entries: [], latestLedger: 1 }),
    getLatestLedger: async () => ({ id: "x", sequence: 1_000, protocolVersion: 23 }),
    getHealth: async () => ({ oldestLedger: 40, latestLedger: 50_000 }),
    getEvents: async () => page([a, b], 50_000, 50_000),
    async simulateTransaction(tx: Transaction) {
      const op = tx.operations[0] as unknown as { func: { invokeContract: xdr.InvokeContractArgs }; auth?: xdr.SorobanAuthorizationEntry[] };
      const args = op.func.invokeContract;
      const contract = Address.fromScAddress(args.contractAddress).toString();
      const method = args.functionName.toString();
      const ok = (retval: xdr.ScVal, auth: xdr.SorobanAuthorizationEntry[] = []) => ({ _parsed: true, id: "1", latestLedger: 1, events: [], minResourceFee: "100", transactionData: new SorobanDataBuilder(), result: { auth, retval } });
      if (method === "get_context_rule") return ok(rule);
      if (method === "get_context_rules_count") return ok(u32(2));
      if (method === "frozen") return ok(xdr.ScVal.scvBool(false));
      if (["balance", "deposited", "withdrawn"].includes(method)) return ok(nativeToScVal(await w.o.sb.read(contract, method), { type: "i128" }));
      if (op.auth?.length) {
        signed.push(`${method} ${contract}`);
        return ok(xdr.ScVal.scvVoid());
      }
      const credentials = xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({ address: new Address(w.dep.pepeAccount).toScAddress(), nonce: xdr.Int64.fromString("7"), signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() }),
      );
      const rootInvocation = new xdr.SorobanAuthorizedInvocation({ function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(args), subInvocations: [] });
      return ok(xdr.ScVal.scvVoid(), [new xdr.SorobanAuthorizationEntry({ credentials, rootInvocation })]);
    },
    async sendTransaction() {
      sent++;
      throw new Error("a dry run must not send");
    },
  } as unknown as rpc.Server;
  const dep = { ...w.dep, networkPassphrase: Networks.TESTNET } as Deployment;
  const secretHex = Buffer.alloc(32, 9).toString("hex");
  const o: RescueActors = { ...w.o, dep, dryRun: true, sb: new Soroban(dep, ownerKey, true, { server, simulateUnfunded: true }), owner: { ...w.o.owner, signer: { ...w.o.owner.signer, secretHex } } };
  const lines: string[] = [];
  const r = await rescue(o, { bookFile: w.bookFile, channels: [b], out: (l) => void lines.push(l), pollMs: 1 });

  assert.deepEqual(r, { refunded: 0n, problems: [] });
  assert.equal(sent, 0);
  assert.deepEqual(w.done, []);
  assert.deepEqual(signed, [`set_frozen ${w.dep.channelGuard}`, `remove_context_rule ${w.dep.pepeAccount}`], "only the simulation saw signatures");
  assert.equal(readFileSync(w.bookFile, "utf8"), old);
  const text = lines.join("\n");
  assert.match(text, /^Dry run: nothing is sent/);
  assert.match(text, /1\. Freeze Pepe/);
  assert.match(text, /2\. Remove the agent's rule 1/);
  assert.match(text, /3\. Take the money back from 2 channel\(s\), 1 USDC in all/);
  assert.ok(text.includes(`${a} (Pepe's book): 0.5 USDC, provider ${w.dep.provider}: close_start, wait 12 ledgers (about 60 s), refund`));
  assert.ok(text.includes(`${b} (named here): 0.5 USDC, provider ${w.dep.provider}: its close is already started, wait until ledger 5000, refund`));
  assert.match(text, /Pepe cannot pay any more until the owner installs a new agent rule/);
  assert.ok(text.endsWith(`Nothing was sent. To do it: pnpm rescue ${b} --yes`));
});
