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
 * finished by running it again.
 *
 * The owner's rule has no limits, and a "channel" may be an address a thief chose. So nothing is
 * signed for one unless it runs the deployment's channel code and its money can only return to
 * Pepe's account, and never a call that carries another call inside it.
 */
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { ChannelBook, migrateBook, type SavedChannel } from "../agent/book.ts";
import { emptied, notFound } from "../agent/pepe.ts";
import { type ChannelReader, type ChannelState, closeStart, readChannel, refund } from "../lib/channel.ts";
import { readJson } from "../lib/json-file.ts";
import { SorobanError } from "../lib/soroban.ts";
import { formatUsdc, type OwnerActors, setFrozen } from "./owner.ts";

/** The owner's actors, with a client that can also read channels. With `dryRun`, nothing is sent. */
export type RescueActors = OwnerActors & { sb: ChannelReader };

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
/** Errors in a row on one channel before this run gives up on it. */
const MAX_ERRORS = 5;
const SECONDS_PER_LEDGER = 5;

export const RESCUE_USAGE = `pnpm rescue [channel C... ...] [--yes]

For a stolen agent key. Freezes Pepe, removes the agent's rule from its account and takes the money
back from every channel in Pepe's book, and from the channels you name. Owner's key only.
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

/** Refuses to sign anything but `contract.method` on its own, with no other call inside it. */
export function onlyThisCall(contract: string, method: string) {
  return (entry: xdr.SorobanAuthorizationEntry): void => {
    const { function: f, subInvocations } = entry.rootInvocation;
    const same =
      f.type === "sorobanAuthorizedFunctionTypeContractFn" &&
      Address.fromScAddress(f.contractFn.contractAddress).toString() === contract &&
      f.contractFn.functionName.toString() === method;
    if (!same || subInvocations.length) throw new Error(`${contract} asks the owner to sign more than ${method}: refused, nothing was signed`);
  };
}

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
  const wrong = (why: string) => new Error(`rule ${id} of ${pepeAccount} ${why}: check agentRuleId in deployments/${network}.json. Nothing was sent.`);
  if (id === ownerRuleId) throw wrong("is the owner's own rule");
  let rule: { signers: unknown[]; policies: unknown[] };
  try {
    rule = (await o.sb.read(pepeAccount, "get_context_rule", xdr.ScVal.scvU32(id))) as typeof rule;
  } catch (e) {
    if (e instanceof SorobanError && e.contractCode === RULE_NOT_FOUND) return undefined;
    throw e;
  }
  // An External signer is ["External", verifier, key bytes].
  const keys = rule.signers.map((s) => (Array.isArray(s) && s[2] instanceof Uint8Array ? Buffer.from(s[2]).toString("hex") : ""));
  if (keys.some((k) => k.startsWith(ownerPublicKey))) throw wrong("holds the owner's key");
  const guarded = rule.policies.map(String).includes(channelGuard);
  if (!guarded && !keys.some((k) => k.startsWith(agentPublicKey))) throw wrong("has neither channel-guard nor the agent's key");
  return { guarded };
}

/** How many rules the account has besides the owner's and the agent's. */
async function otherRules(o: RescueActors, agentRule: boolean): Promise<number> {
  const n = Number(await o.sb.read(o.dep.pepeAccount, "get_context_rules_count"));
  return n - 1 - (agentRule ? 1 : 0);
}

const removeAgentRule = (o: RescueActors) =>
  o.sb.invoke(o.dep.pepeAccount, "remove_context_rule", [xdr.ScVal.scvU32(o.dep.agentRuleId)], o.owner, [], onlyThisCall(o.dep.pepeAccount, "remove_context_rule"));

/** A channel to take back: from Pepe's book (with its record), named by the owner, or both. */
interface Target {
  id: string;
  rec?: SavedChannel;
}

/** Reads the book without writing to it. A book that cannot be read is a problem, never a reason to stop. */
function targets(opts: RescueOptions, out: (s: string) => void, problems: string[]): Target[] {
  let records: SavedChannel[] = [];
  try {
    const raw = readJson<unknown>(opts.bookFile);
    if (raw === undefined) out(`No channel book at ${opts.bookFile}. If Pepe runs on another machine, copy it here, set LEASH_DATA_DIR, or name the channels.`);
    records = Object.values(migrateBook(raw).book.channels).sort((a, b) => a.createdAt - b.createdAt);
  } catch (e) {
    problems.push(`Pepe's book was not read: ${line1(e)}`);
  }
  const known = new Set(records.map((r) => r.channel));
  return [...records.map((rec) => ({ id: rec.channel, rec })), ...(opts.channels ?? []).filter((id) => !known.has(id)).map((id) => ({ id }))];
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
  const rule = await readAgentRule(o);
  return o.dryRun ? show(o, opts, rule, out) : run(o, opts, rule, out);
}

const CANNOT_PAY =
  "Pepe cannot pay any more until the owner installs a new agent rule, with a new key and channel-guard as its policy (add_context_rule). Its money stays in its account, under the owner's key.";
const strangers = (o: RescueActors) =>
  `Only channels in Pepe's book or named here are covered. A thief may have opened others: look for channel_approved events of ${o.dep.channelGuard}, then run this again with their ids.`;
const otherRulesNote = (n: number) => `The account has ${n} more rule(s) this command does not touch: check that none of them holds the stolen key.`;

// ---------- the dry run ----------

async function show(o: RescueActors, opts: RescueOptions, rule: AgentRule | undefined, out: (s: string) => void): Promise<RescueResult> {
  const { agentRuleId, ownerRuleId, pepeAccount, channelGuard } = o.dep;
  const problems: string[] = [];
  out(`Dry run: nothing is sent. Pepe's account ${pepeAccount}, signed by the owner's rule ${ownerRuleId}.`);

  if (!rule) out(`1. Freeze: not needed, the agent's rule ${agentRuleId} is already gone.`);
  else if (!rule.guarded) out(`1. Freeze: not possible, the agent's rule ${agentRuleId} has no channel-guard. Its key has NO LIMITS now: do step 2 at once.`);
  else {
    try {
      const r = await setFrozen(o, true);
      out(r.tx ? `1. Freeze Pepe (set_frozen on ${channelGuard}). The simulation accepted it.` : "1. Freeze: Pepe is already frozen.");
    } catch (e) {
      out(`1. Freeze: the simulation refused it (${line1(e)}). Step 2 stops everything a freeze stops.`);
    }
  }
  if (rule) {
    await removeAgentRule(o);
    out(`2. Remove the agent's rule ${agentRuleId} (remove_context_rule on ${pepeAccount}). The simulation accepted it.`);
  } else out(`2. Remove the agent's rule: already gone.`);

  let total = 0n;
  let empty = 0;
  const lines: string[] = [];
  for (const t of targets(opts, out, problems)) {
    const from = t.rec ? "Pepe's book" : "named here";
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

  const others = await otherRules(o, rule !== undefined);
  if (others > 0) out(otherRulesNote(others));
  out(strangers(o));
  out(`After this, ${CANNOT_PAY}`);
  for (const p of problems) out(`PROBLEM: ${p}`);
  if (!rule && !lines.length && !problems.length) out("Nothing was sent, and nothing is left to do.");
  else out(`Nothing was sent. To do it: pnpm rescue ${[...(opts.channels ?? []), "--yes"].join(" ")}`);
  return { refunded: 0n, problems };
}

// ---------- the real run ----------

async function run(o: RescueActors, opts: RescueOptions, rule: AgentRule | undefined, out: (s: string) => void): Promise<RescueResult> {
  const { agentRuleId } = o.dep;
  const problems: string[] = [];
  out("If this stops, run the same command again: it does only what is left.");

  // 1 and 2. Lock the thief out.
  if (rule?.guarded) {
    try {
      const r = await setFrozen(o, true);
      out(r.tx ? `froze Pepe: ${r.tx.hash}` : "Pepe is already frozen");
    } catch (e) {
      // Removing the rule stops everything a freeze stops, so go on.
      out(`the freeze failed (${line1(e)}); going on to remove the agent's rule`);
    }
  } else if (rule) out(`the agent's rule ${agentRuleId} has no channel-guard, so there is nothing to freeze: removing it`);
  if (rule) {
    try {
      out(`removed the agent's rule ${agentRuleId}: ${(await removeAgentRule(o)).hash}`);
    } catch (e) {
      // The answer may have been lost after the call went through.
      if ((e instanceof SorobanError && e.didNothing) || (await readAgentRule(o))) throw e;
      out(`the agent's rule ${agentRuleId} is gone (the answer was lost: ${line1(e)})`);
    }
  } else out(`the agent's rule ${agentRuleId} is already gone`);
  out(CANNOT_PAY);

  // 3. Take the money back.
  const refunded = await takeBack(o, targets(opts, out, problems), opts, out, problems);
  out(`${formatUsdc(refunded)} back in Pepe's account.`);
  for (const p of problems) out(`PROBLEM: ${p}`);
  if (problems.length) out("Not finished: look at each problem, then run the same command again.");
  out(strangers(o));
  const others = await otherRules(o, false);
  if (others > 0) out(otherRulesNote(others));
  return { refunded, problems };
}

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
    errors: number;
  }
  let refunded = 0n;
  let empty = 0;
  let left: Job[] = all.map((t) => ({ ...t, errors: 0 }));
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
        next.push(j);
        if (st.closeEffectiveAt === undefined) {
          const { hash } = await closeStart(o.sb, o.owner, j.id, onlyThisCall(j.id, "close_start"));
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
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 4000));
  }
  if (empty) out(`${empty} channel(s) held nothing already.`);
  return refunded;
}
