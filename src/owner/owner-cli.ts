/**
 * `pnpm run owner <command>`: the owner's controls over channel-guard, with the owner's key only.
 * It reads .env.<network>.owner (OWNER_SECRET_HEX, optional FEE_PAYER_SECRET) and never
 * Pepe's .env.<network> or .env.<network>.vouchers. Every write takes --dry-run, which
 * signs and simulates the call but sends nothing. Run `pnpm run owner help` for the list.
 * (Not `pnpm owner`: that runs pnpm's own registry command, not this script.)
 */
import { verboseStack } from "../lib/cli.ts";
import { explain } from "../lib/explain.ts";
import {
  approveProvider,
  feePayerProblem,
  formatUsdc,
  fundHint,
  keepAlive,
  loadOwner,
  type MoneyReader,
  moneyLines,
  type Outcome,
  type OwnerActors,
  parseAddress,
  parseAddressList,
  parseUsdc,
  readParams,
  readStatus,
  removeProvider,
  setDailyLimit,
  setFrozen,
  setMerchants,
  setProviderLimit,
  setTerms,
  ttlDays,
} from "./owner.ts";

const HELP = `pnpm run owner <command> [--dry-run]   (not \`pnpm owner\`, which is pnpm's registry command)

Read only:
  status                         params, today's spend, freeze, Pepe's balance and channels, providers and their caps, merchants, TTLs
  terms                          the channel factory, the token and the longest refund wait

Owner writes (signed through the owner rule; --dry-run simulates and sends nothing):
  freeze | unfreeze              the emergency stop (set_frozen)
  approve <G...>                 add a provider (set_providers)
  remove <G...>                  remove a provider (set_providers)
  limit <usdc>                   the daily limit (set_daily_limit), at least max_payment
  provider-limit <G...> <usdc>   one provider's daily cap inside it (set_provider_limit); 0 removes it
  merchants <G,G,...|none> <max_usdc>
                                 who Pepe may pay directly, and the most per payment (set_merchants); 0 turns it off
  terms set <factory C...> <token C...> <max_refund_wait_ledgers>
                                 change the factory, the token and the longest refund wait (set_terms)

Anyone:
  keep-alive                     renew the rule's storage on-chain (keep_alive, no owner signature)

Keys: .env.<network>.owner (OWNER_SECRET_HEX). Fees are paid by FEE_PAYER_SECRET if set,
otherwise by the owner's key used as a G account, which must be funded on the network.`;

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const [cmd, ...rest] = args.filter((x) => x !== "--dry-run" && x !== "--"); // pnpm passes a bare -- on

function usage(msg: string): never {
  console.error(`owner: ${msg}\n\n${HELP}`);
  process.exit(2);
}

function arg(i: number, name: string): string {
  const v = rest[i];
  if (v === undefined) usage(`${cmd} needs ${name}`);
  return v;
}

async function status(o: OwnerActors & MoneyReader): Promise<void> {
  const s = await readStatus(o);
  const p = s.params;
  console.log(`channel-guard ${o.dep.channelGuard}, Pepe's account ${o.dep.pepeAccount}, agent rule ${o.dep.agentRuleId}, at ledger ${s.ledger}`);
  console.log(`frozen:        ${s.frozen ? "YES (no money into channels)" : "no"}`);
  console.log(`daily limit:   ${formatUsdc(p.daily_limit)}, spent today ${formatUsdc(s.spentToday)}, left ${formatUsdc(p.daily_limit - s.spentToday > 0n ? p.daily_limit - s.spentToday : 0n)}`);
  for (const line of await moneyLines(o, s.ledger)) console.log(line);
  console.log(`providers:     ${s.providers.length}`);
  for (const pr of s.providers) {
    console.log(`  ${pr.address}  spent today ${formatUsdc(pr.spentToday)}, own cap ${pr.limit === undefined ? "none (daily limit only)" : formatUsdc(pr.limit)}`);
  }
  console.log(`merchants:     ${p.merchants.length ? p.merchants.join(", ") : "none"}`);
  console.log(`max_payment:   ${p.max_payment === 0n ? "0 (direct payments off)" : formatUsdc(p.max_payment)}`);
  console.log(`terms:         factory ${p.factory}, token ${p.token}, max refund wait ${p.max_refund_wait} ledgers`);
  console.log(`voucher key:   ${Buffer.from(p.commitment_key).toString("hex")}`);
  console.log("TTL (about 5 s a ledger):");
  for (const t of s.ttl) {
    const left = t.liveUntil === undefined ? (t.what === "the freeze flag" ? "absent (not frozen)" : "absent") : `${ttlDays(t.liveUntil, s.ledger).toFixed(1)} days (to ledger ${t.liveUntil})`;
    console.log(`  ${t.what.padEnd(28)} ${left}`);
  }
  console.log(`fee payer:     ${s.feePayer.address} ${s.feePayer.funded ? "(funded)" : "(NOT funded: writes need it, see below)"}`);
  if (!s.feePayer.funded) console.log(fundHint(o));
}

async function terms(o: OwnerActors): Promise<void> {
  const p = await readParams(o);
  console.log(`factory:         ${p.factory}`);
  console.log(`token:           ${p.token}`);
  console.log(`max refund wait: ${p.max_refund_wait} ledgers`);
}

async function write(o: OwnerActors): Promise<Outcome> {
  switch (cmd) {
    case "freeze":
      return setFrozen(o, true);
    case "unfreeze":
      return setFrozen(o, false);
    case "approve":
      return approveProvider(o, parseAddress(arg(0, "a provider address"), "provider"));
    case "remove":
      return removeProvider(o, parseAddress(arg(0, "a provider address"), "provider"));
    case "limit":
      return setDailyLimit(o, parseUsdc(arg(0, "an amount in USDC")));
    case "provider-limit":
      return setProviderLimit(o, parseAddress(arg(0, "a provider address"), "provider"), parseUsdc(arg(1, "an amount in USDC")));
    case "merchants":
      return setMerchants(o, parseAddressList(arg(0, "a comma-separated list of merchants, or none"), "merchant"), parseUsdc(arg(1, "the most per payment, in USDC")));
    case "terms": {
      const wait = arg(3, "the longest refund wait in ledgers");
      if (!/^\d+$/.test(wait)) usage("the refund wait is a whole number of ledgers");
      return setTerms(o, arg(1, "the factory"), arg(2, "the token"), Number(wait));
    }
    case "keep-alive":
      return keepAlive(o);
    default:
      usage(`unknown command ${cmd}`);
  }
}

if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
  console.log(HELP);
  process.exit(0);
}

// Checked before any key is read: a mistyped --dry-run must not become a real send, nor an extra address be dropped.
const TAKES: Record<string, number> = { approve: 1, remove: 1, limit: 1, "provider-limit": 2, merchants: 2, terms: rest[0] === "set" ? 4 : 1 };
const unknown = rest.find((x) => x.startsWith("-"));
if (unknown !== undefined) usage(`unknown option ${unknown}; the only one is --dry-run`);
if (cmd in TAKES || ["status", "freeze", "unfreeze", "keep-alive"].includes(cmd)) {
  const most = TAKES[cmd] ?? 0;
  if (rest.length > most) usage(`${cmd} takes ${most === 0 ? "no argument" : `at most ${most}`}, got ${rest.join(" ")}`);
}

const readOnly = cmd === "status" || (cmd === "terms" && rest[0] !== "set");
if (cmd === "terms" && rest[0] !== undefined && rest[0] !== "set") usage("terms takes no argument, or `set <factory> <token> <wait>`");
let o: ReturnType<typeof loadOwner> | undefined;
try {
  // Reads and dry runs only simulate, so they work before the fee payer is funded.
  o = loadOwner({ dryRun: dryRun || readOnly });
  if (cmd === "status") await status(o);
  else if (readOnly) await terms(o);
  else {
    const problem = await feePayerProblem(o);
    if (problem) {
      console.error(`owner ${cmd}: ${problem}`);
      process.exit(1);
    }
    const r = await write(o);
    if (!r.tx) console.log(`nothing to do: ${r.what}`);
    else if (dryRun) {
      const by = r.permissionless ? "with no signature but the fee payer's" : `signed by the owner rule ${o.owner.ruleId}`;
      console.log(`dry run: ${r.what}. The simulation accepted it, ${by}; nothing was sent.`);
    }
    else console.log(`${r.what}: ${r.tx.hash} (ledger ${r.tx.ledger})\n  https://stellar.expert/explorer/${o.dep.network}/tx/${r.tx.hash}`);
    if (r.note) console.log(r.note);
  }
} catch (e) {
  const { by, detail } = explain(e, o?.dep.channelGuard ?? "");
  console.error(by === "client" ? `owner ${cmd}: ${detail}` : `owner ${cmd}${dryRun ? " (dry run)" : ""} refused by ${by}: ${detail}`);
  verboseStack(e);
  process.exit(1);
}
