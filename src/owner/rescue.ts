/**
 * What `pnpm rescue` does when the agent's key is stolen: it takes the money back from every open
 * channel with the owner's key only.
 *
 * A freeze is not enough. The channel lets its funder call `close_start` again while the refund wait
 * runs, each call starts the wait again, and channel-guard allows the call even while frozen. So a
 * thief with the agent's key can hold a refund back for as long as it likes. The way out:
 *
 * 1. freeze Pepe, so no more money goes into channels;
 * 2. remove the agent's whole context rule from Pepe's account, so its key can sign nothing.
 *    Never `remove_policy`: that would leave the key on the account with no limits at all;
 * 3. through the owner's rule: `close_start` (if nobody started the close), wait, `refund`.
 *
 * Every step first reads the chain and does only what is missing, so a run that was interrupted is
 * finished by running it again. An RPC that fails for a moment does not end the run.
 *
 * The channels are the ones in Pepe's book, the ones channel-guard's events show (a thief's are only
 * there) and the ones the owner names.
 *
 * The owner's rule has no limits, and a "channel" may be an address a thief chose. So nothing is
 * signed for one unless it runs the deployment's channel code and its money can only return to
 * Pepe's account, and never a call other than the one asked for, or with another call inside it.
 */
import { Address, type rpc, StrKey, xdr } from "@stellar/stellar-sdk";
import { ChannelBook, migrateBook, type SavedChannel } from "../agent/book.ts";
import { emptied, notFound } from "../agent/pepe.ts";
import { type ChannelReader, type ChannelState, closeStart, readChannel, refund } from "../lib/channel.ts";
import { approvedChannels } from "../lib/events.ts";
import { readJson } from "../lib/json-file.ts";
import { SorobanError, type TxResult } from "../lib/soroban.ts";
import { isFrozen } from "./freeze.ts";
import { formatUsdc, type OwnerActors } from "./owner.ts";

/** The owner's actors, with a client that can also read channels and events. With `dryRun`, nothing is sent. */
export type RescueActors = OwnerActors & { sb: ChannelReader & { server: Pick<rpc.Server, "getHealth" | "getEvents"> } };

export interface RescueOptions {
  /** Pepe's channel book. */
  bookFile: string;
  /** Channels to take back besides the ones in the book. */
  channels?: string[];
  out?: (line: string) => void;
  pollMs?: number;
}

export interface RescueResult {
  /** What came back to Pepe's account in this run. */
  refunded: bigint;
  /** What still needs the owner. Empty when all is done. */
  problems: string[];
}

/** OpenZeppelin's SmartAccountError::ContextRuleNotFound (stellar-accounts 0.8). */
const RULE_NOT_FOUND = 3000;
/** Errors in a row on one step or channel before this run gives up on it. */
const MAX_ERRORS = 5;
/** How often the wait of one channel may start again under this run before it gives up on it. */
const MAX_RESTARTS = 3;
/** Rule ids looked at to find the account's other rules. Ids are given in order and never used again. */
const MAX_RULE_IDS = 50;
const SECONDS_PER_LEDGER = 5;

export const RESCUE_USAGE = `pnpm rescue [channel C... ...] [--yes]

For a stolen agent key. Freezes Pepe, removes the agent's rule from its account and takes the money
back from every channel in Pepe's book or in channel-guard's recent events, and from the channels you
name. Owner's key only.
Without --yes it shows what it would do and sends nothing. If it stops, run it again.`;

/** The command line: channel ids and --yes. Throws on anything else, so a typo never runs. */
export function parseRescueArgs(args: string[]): { yes: boolean; channels: string[] } {
  let yes = false;
  let dry = false;
  const channels: string[] = [];
  for (const a of args) {
    if (a === "--yes") yes = true;
    else if (a === "--dry-run") dry = true;
    else if (StrKey.isValidContract(a)) channels.push(a);
    else throw new Error(`"${a}" is not a channel id (C...) or --yes`);
  }
  if (yes && dry) throw new Error("--yes and --dry-run exclude each other");
  return { yes, channels: [...new Set(channels)] };
}

const line1 = (e: unknown) => (e as Error).message.split("\n")[0] ?? "";
const about = (ledgers: number) => `about ${ledgers * SECONDS_PER_LEDGER} s`;

/** This command will not go on, and trying again would not change that. */
class Refused extends Error {}

/** Refuses to sign anything but `contract.method(args)` on its own, with no other call inside it. */
export function onlyThisCall(contract: string, method: string, args: xdr.ScVal[] = []) {
  const same = (got: xdr.ScVal[]) => got.length === args.length && args.every((a, i) => a.toXDR("base64") === got[i]?.toXDR("base64"));
  return (entry: xdr.SorobanAuthorizationEntry): void => {
    const { function: f, subInvocations } = entry.rootInvocation;
    const asked =
      f.type === "sorobanAuthorizedFunctionTypeContractFn" &&
      Address.fromScAddress(f.contractFn.contractAddress).toString() === contract &&
      f.contractFn.functionName.toString() === method &&
      same(f.contractFn.args);
    if (!asked || subInvocations.length) throw new Refused(`${contract} asks the owner to sign more than ${method}: refused, nothing was signed`);
  };
}

/** One call through the owner's rule, and nothing else in it. */
const asOwner = (o: RescueActors, contract: string, method: string, args: xdr.ScVal[]) => o.sb.invoke(contract, method, args, o.owner, [], onlyThisCall(contract, method, args));

const removeAgentRule = (o: RescueActors) => asOwner(o, o.dep.pepeAccount, "remove_context_rule", [xdr.ScVal.scvU32(o.dep.agentRuleId)]);

/** Returns undefined when Pepe is already frozen. */
async function freezePepe(o: RescueActors): Promise<TxResult | undefined> {
  if (await isFrozen(o)) return undefined;
  return asOwner(o, o.dep.channelGuard, "set_frozen", [xdr.ScVal.scvBool(true), xdr.ScVal.scvU32(o.dep.agentRuleId), new Address(o.dep.pepeAccount).toScVal()]);
}

interface Rule {
  signers: unknown[];
  policies: unknown[];
}

/** Undefined when the account has no such rule. */
async function readRule(o: RescueActors, id: number): Promise<Rule | undefined> {
  try {
    return (await o.sb.read(o.dep.pepeAccount, "get_context_rule", xdr.ScVal.scvU32(id))) as Rule;
  } catch (e) {
    if (e instanceof SorobanError && e.contractCode === RULE_NOT_FOUND) return undefined;
    throw e;
  }
}

/** The keys of a rule, in hex. An External signer is ["External", verifier, key bytes]. */
const keysOf = (rule: Rule) => rule.signers.map((s) => (Array.isArray(s) && s[2] instanceof Uint8Array ? Buffer.from(s[2]).toString("hex") : ""));

interface AgentRule {
  /** The rule has channel-guard as a policy. */
  guarded: boolean;
}

/**
 * The agent's rule, or undefined when it is already gone. Throws when the rule the deployment file
 * names is not the agent's: removing the owner's rule would lock the account for good.
 */
async function readAgentRule(o: RescueActors): Promise<AgentRule | undefined> {
  const { agentRuleId: id, ownerRuleId, pepeAccount, channelGuard, ownerPublicKey, agentPublicKey, network } = o.dep;
  const wrong = (why: string) => new Refused(`rule ${id} of ${pepeAccount} ${why}: check agentRuleId in deployments/${network}.json. It was not removed.`);
  if (id === ownerRuleId) throw wrong("is the owner's own rule");
  const rule = await readRule(o, id);
  if (!rule) return undefined;
  const keys = keysOf(rule);
  if (keys.some((k) => k.startsWith(ownerPublicKey))) throw wrong("holds the owner's key");
  const guarded = rule.policies.map(String).includes(channelGuard);
  if (!guarded && !keys.some((k) => k.startsWith(agentPublicKey))) throw wrong("has neither channel-guard nor the agent's key");
  return { guarded };
}

/**
 * Says which rules the account has besides the owner's and the agent's: this command does not touch
 * them, and a stolen key on one of them could still restart every wait. One with the agent's key is a problem.
 */
async function otherRules(o: RescueActors, agentRule: boolean, out: (s: string) => void, problems: string[]): Promise<void> {
  const { pepeAccount, ownerRuleId, agentRuleId, agentPublicKey, network } = o.dep;
  const how = `set agentRuleId to it in deployments/${network}.json and run this again`;
  try {
    let left = Number(await o.sb.read(pepeAccount, "get_context_rules_count")) - 1 - (agentRule ? 1 : 0);
    for (let id = 0; left > 0 && id < MAX_RULE_IDS; id++) {
      if (id === ownerRuleId || id === agentRuleId) continue;
      const rule = await readRule(o, id);
      if (!rule) continue;
      left--;
      if (keysOf(rule).some((k) => k.startsWith(agentPublicKey))) problems.push(`rule ${id} of the account holds the agent's key too, so the thief is not locked out: ${how}`);
      else out(`The account also has rule ${id}, which this command does not touch. If the stolen key is on it, ${how}.`);
    }
    if (left > 0) out(`The account has ${left} more rule(s) this command did not find: check that none of them holds the stolen key.`);
  } catch (e) {
    out(`The account's other rules were not read (${line1(e)}): check that none of them holds the stolen key.`);
  }
}

/** A channel to take back. */
interface Target {
  id: string;
  from: "Pepe's book" | "named here" | "channel-guard's events";
  /** Its record in Pepe's book. */
  rec?: SavedChannel;
}

/**
 * Pepe's book, the channels the owner names, and the ones channel-guard's events show. Reads the book
 * without writing to it. A book that cannot be read is a problem, never a reason to stop.
 */
async function targets(o: RescueActors, opts: RescueOptions, out: (s: string) => void, problems: string[]): Promise<Target[]> {
  let records: SavedChannel[] = [];
  try {
    const raw = readJson<unknown>(opts.bookFile);
    if (raw === undefined) out(`No channel book at ${opts.bookFile}. If Pepe runs on another machine, copy it here, set LEASH_DATA_DIR, or name the channels.`);
    records = Object.values(migrateBook(raw).book.channels).sort((a, b) => a.createdAt - b.createdAt);
  } catch (e) {
    problems.push(`Pepe's book was not read: ${line1(e)}`);
  }
  const all = new Map<string, Target>(records.map((rec) => [rec.channel, { id: rec.channel, from: "Pepe's book", rec }]));
  for (const id of opts.channels ?? []) if (!all.has(id)) all.set(id, { id, from: "named here" });
  try {
    const { since, channels } = await approvedChannels(o.sb.server, o.dep.channelGuard, o.dep.pepeAccount);
    const more = channels.filter((id) => !all.has(id));
    for (const id of more) all.set(id, { id, from: "channel-guard's events" });
    out(`channel-guard's events since ledger ${since} show ${more.length} more channel(s). The RPC has no older events: if a thief may have opened one before that, name it.`);
  } catch (e) {
    out(
      `channel-guard's events were not read (${line1(e)}), so only channels in Pepe's book or named here are covered. A thief may have opened others: run this again, or look for channel_approved events of ${o.dep.channelGuard} and name them.`,
    );
  }
  return [...all.values()];
}

/** Why the owner must not sign for this contract, or undefined when it is one of Pepe's channels. */
function notPepes(o: RescueActors, st: ChannelState): string | undefined {
  if (st.wasmHash !== o.dep.channelWasmHash) return "it does not run this deployment's channel code";
  if (st.from !== o.dep.pepeAccount) return `its money goes back to ${st.from}, not to Pepe's account`;
  return undefined;
}

/** A record whose channel the RPC does not know may simply never have been opened. */
const neverOpened = (t: Target, e: unknown) => notFound(e) && (t.rec?.status === "pending" || t.rec?.status === "closed");

/**
 * Runs the rescue, or with `o.dryRun` only shows it. The order matters: the thief is locked out
 * before any channel is read, and no trouble with a channel or the book can stop that.
 */
export async function rescue(o: RescueActors, opts: RescueOptions): Promise<RescueResult> {
  const out = opts.out ?? ((s: string) => console.log(s));
  return o.dryRun ? show(o, opts, out) : run(o, opts, out);
}

const cannotPay = (o: RescueActors) =>
  `Pepe cannot pay any more until the owner installs a new agent rule, with a new key and channel-guard as its policy (add_context_rule), and writes its id and key in deployments/${o.dep.network}.json. Its money stays in its account, under the owner's key.`;

// ---------- the dry run ----------

async function show(o: RescueActors, opts: RescueOptions, out: (s: string) => void): Promise<RescueResult> {
  const rule = await readAgentRule(o);
  const { agentRuleId, ownerRuleId, pepeAccount, channelGuard } = o.dep;
  const problems: string[] = [];
  out(`Dry run: nothing is sent. Pepe's account ${pepeAccount}, signed by the owner's rule ${ownerRuleId}.`);

  if (!rule) out(`1. Freeze: not needed, the agent's rule ${agentRuleId} is already gone.`);
  else if (!rule.guarded) out(`1. Freeze: not possible, the agent's rule ${agentRuleId} has no channel-guard. Its key has NO LIMITS now: do step 2 at once.`);
  else {
    try {
      out((await freezePepe(o)) ? `1. Freeze Pepe (set_frozen on ${channelGuard}). The simulation accepted it.` : "1. Freeze: Pepe is already frozen.");
    } catch (e) {
      out(`1. Freeze: the simulation refused it (${line1(e)}). Step 2 stops everything a freeze stops.`);
    }
  }
  if (rule) {
    await removeAgentRule(o);
    out(`2. Remove the agent's rule ${agentRuleId} (remove_context_rule on ${pepeAccount}). The simulation accepted it.`);
  } else out(`2. Remove the agent's rule: already gone.`);

  await otherRules(o, rule !== undefined, out, problems);

  let total = 0n;
  let empty = 0;
  const lines: string[] = [];
  for (const t of await targets(o, opts, out, problems)) {
    const { from } = t;
    try {
      const st = await readChannel(o.sb, t.id);
      const why = notPepes(o, st);
      if (why) problems.push(`${t.id} (${from}): ${why}; it would be left alone`);
      else if (emptied(st)) empty++;
      else {
        total += st.balance;
        const wait = `${st.refundWaitingPeriod} ledgers (${about(st.refundWaitingPeriod)})`;
        const todo = st.closeEffectiveAt === undefined ? `close_start, wait ${wait}, refund` : `its close is already started, wait until ledger ${st.closeEffectiveAt}, refund`;
        lines.push(`   ${t.id} (${from}): ${formatUsdc(st.balance)}, provider ${st.to}: ${todo}`);
      }
    } catch (e) {
      if (neverOpened(t, e)) empty++;
      else problems.push(`${t.id} (${from}): ${line1(e)}`);
    }
  }
  out(`3. Take the money back from ${lines.length} channel(s), ${formatUsdc(total)} in all. A provider may cash Pepe's last voucher during the wait.`);
  for (const l of lines) out(l);
  if (empty) out(`   ${empty} more channel(s) hold nothing.`);

  out(`After this, ${cannotPay(o)}`);
  for (const p of problems) out(`PROBLEM: ${p}`);
  if (!rule && !lines.length && !problems.length) out("Nothing was sent, and nothing is left to do.");
  else out(`Nothing was sent. To do it: pnpm rescue ${[...(opts.channels ?? []), "--yes"].join(" ")}`);
  return { refunded: 0n, problems };
}

// ---------- the real run ----------

async function run(o: RescueActors, opts: RescueOptions, out: (s: string) => void): Promise<RescueResult> {
  const problems: string[] = [];
  out("If this stops, run the same command again: it does only what is left.");

  // 1 and 2. Lock the thief out.
  await lockOut(o, opts, out);
  out(cannotPay(o));
  await otherRules(o, false, out, problems);

  // 3. Take the money back.
  const refunded = await takeBack(o, await targets(o, opts, out, problems), opts, out, problems);
  out(`${formatUsdc(refunded)} back in Pepe's account.`);
  for (const p of problems) out(`PROBLEM: ${p}`);
  if (problems.length) out("Not finished: look at each problem, then run the same command again.");
  return { refunded, problems };
}

/**
 * Freezes Pepe and removes the agent's rule. Until the rule is gone nothing else helps, so one failed
 * request or lost answer does not end it: it reads the rule again and goes on.
 */
async function lockOut(o: RescueActors, opts: RescueOptions, out: (s: string) => void): Promise<void> {
  const { agentRuleId } = o.dep;
  let frozen = false;
  for (let errors = 1; ; errors++) {
    try {
      const rule = await readAgentRule(o);
      if (!rule) return out(`the agent's rule ${agentRuleId} is already gone`);
      if (!rule.guarded) out(`the agent's rule ${agentRuleId} has no channel-guard, so there is nothing to freeze: removing it`);
      else if (!frozen) {
        try {
          const tx = await freezePepe(o);
          out(tx ? `froze Pepe: ${tx.hash}` : "Pepe is already frozen");
          frozen = true;
        } catch (e) {
          // Removing the rule stops everything a freeze stops, so go on.
          out(`the freeze failed (${line1(e)}); going on to remove the agent's rule`);
        }
      }
      out(`removed the agent's rule ${agentRuleId}: ${(await removeAgentRule(o)).hash}`);
      return;
    } catch (e) {
      if (e instanceof Refused || errors >= MAX_ERRORS) {
        out(`The agent's rule ${agentRuleId} was NOT removed: whoever has its key can still use it.`);
        throw e;
      }
      out(`the agent's rule may still be there (${line1(e)}); trying again`);
      await pause(opts);
    }
  }
}

const pause = (opts: RescueOptions) => new Promise((r) => setTimeout(r, opts.pollMs ?? 4000));

/** Each round reads every channel left and does the next thing it needs, so it does not matter who did the steps before. */
async function takeBack(o: RescueActors, all: Target[], opts: RescueOptions, out: (s: string) => void, problems: string[]): Promise<bigint> {
  const book = new ChannelBook(opts.bookFile);
  const note = (t: Target, fields: Partial<SavedChannel>) => {
    if (!t.rec || (t.rec.status === "closed" && !fields.refundTx)) return;
    try {
      book.patch(t.id, fields);
    } catch (e) {
      out(`Pepe's book was not updated for ${t.id}: ${line1(e)}`);
    }
  };
  interface Job extends Target {
    /** The channel when this run first read it. */
    start?: ChannelState;
    refundTx?: string;
    /** This run started its close. */
    closing?: boolean;
    /** The end of its wait when last read, and how often that moved later. */
    waitEnd?: number;
    restarts: number;
    errors: number;
  }
  let refunded = 0n;
  let empty = 0;
  let left: Job[] = all.map((t) => ({ ...t, restarts: 0, errors: 0 }));
  while (left.length) {
    const next: Job[] = [];
    let until = 0;
    let sequence = 0;
    for (const j of left) {
      try {
        const st = await readChannel(o.sb, j.id);
        const why = notPepes(o, st);
        if (why) {
          problems.push(`${j.id}: ${why}; it was left alone`);
          continue;
        }
        const start = j.start ?? st;
        j.start = start;
        if (emptied(st)) {
          if (start.balance === 0n) empty++;
          else {
            const took = st.withdrawn - start.withdrawn;
            refunded += start.balance - took;
            if (took > 0n) out(`${j.id}: the provider cashed ${formatUsdc(took)} of Pepe's vouchers`);
            out(`${j.id}: ${formatUsdc(start.balance - took)} back`);
          }
          note(j, { status: "closed", refundTx: j.refundTx });
          continue;
        }
        if (st.balance === 0n) throw new Error("the RPC says it is empty, but not that it was closed");
        if (st.closeEffectiveAt !== undefined) {
          // Only this account can start the wait again, and the agent's rule is gone.
          if (j.waitEnd !== undefined && st.closeEffectiveAt > j.waitEnd) {
            out(`${j.id}: somebody started its wait again, it now ends at ledger ${st.closeEffectiveAt}`);
            if (++j.restarts >= MAX_RESTARTS) {
              problems.push(`${j.id}: somebody keeps starting its wait again: a stolen key is still on another rule of the account`);
              continue;
            }
          }
          j.waitEnd = st.closeEffectiveAt;
        }
        next.push(j);
        if (st.closeEffectiveAt === undefined) {
          // A second close_start would only make the wait longer.
          if (j.closing) throw new Error("the RPC does not show its close yet");
          const { hash } = await closeStart(o.sb, o.owner, j.id, onlyThisCall(j.id, "close_start"));
          j.closing = true;
          out(`${j.id}: ${formatUsdc(st.balance)}, close_start ${hash}`);
          note(j, { status: "closing", closeTx: hash });
        } else {
          ({ sequence } = await o.sb.server.getLatestLedger());
          if (sequence < st.closeEffectiveAt) until = Math.max(until, st.closeEffectiveAt);
          else {
            j.refundTx = (await refund(o.sb, o.owner, j.id, onlyThisCall(j.id, "refund"))).hash;
            out(`${j.id}: refund ${j.refundTx}`);
          }
        }
        j.errors = 0;
      } catch (e) {
        if (neverOpened(j, e)) {
          empty++;
          continue;
        }
        if (!next.includes(j)) next.push(j);
        j.errors++;
        if (j.errors < MAX_ERRORS && !notFound(e)) out(`${j.id}: ${line1(e)}; trying again`);
        else {
          next.splice(next.indexOf(j), 1);
          problems.push(`${j.id}: ${line1(e)}`);
        }
      }
    }
    left = next;
    if (!left.length) break;
    if (until) out(`waiting: ledger ${sequence} of ${until} (${until - sequence} left, ${about(until - sequence)}), ${left.length} channel(s) to go`);
    await pause(opts);
  }
  if (empty) out(`${empty} channel(s) held nothing already.`);
  return refunded;
}
