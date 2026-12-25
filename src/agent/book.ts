/**
 * Pepe's channel book: one record per channel, keyed by the channel's address.
 *
 * A record is never dropped while its channel may still hold money:
 *
 * - `pending`: the open is being sent (or its answer was lost). The address is
 *   known before sending (see `channelAddress`), so the channel can be found again.
 * - `open`: Pepe pays through it.
 * - `closing`: Pepe no longer uses it (a close was started on chain, the voucher
 *   key was rotated, or it ran out). `pnpm reclaim` closes it and takes the rest back.
 * - `closed`: it holds nothing any more, or the open never landed. When that rests only on an
 *   RPC that did not know the channel, the record says `unproven`: Pepe looks again, and a channel
 *   that turns up with money in it is open after all. No other record leaves `closed`.
 *
 * `signed` (the highest amount Pepe signed) only ever goes up, whoever writes.
 * The voucher key's secret is never written here: only its public key.
 *
 * Several processes may share the file (`pnpm demo` and `pnpm gateway` on one
 * `data/`): every change is a read-change-write under the file's lock.
 */
import { readJson, updateJson } from "../lib/json-file.ts";
import { CommitmentSigner } from "../lib/channel.ts";

export type ChannelStatus = "pending" | "open" | "closing" | "closed";

export interface SavedChannel {
  channel: string;
  provider: string;
  /** The voucher key this channel checks (ed25519 public key, hex). The secret stays in Pepe's key file. */
  commitmentPublicHex: string;
  /** Highest amount Pepe has signed so far. */
  signed: string;
  /** The last debt Pepe acknowledged, and what `signed` was right after. Used only to tell the user it was settled. */
  debt?: { amount: string; signed: string };
  status: ChannelStatus;
  /** Missing while pending, or when the open landed but its answer was lost. */
  openTx?: string;
  /** The salt the open was sent with (hex), so a lost open can be traced. */
  salt?: string;
  /** When Pepe wrote the record down (ms since 1970). */
  createdAt: number;
  closeTx?: string;
  refundTx?: string;
  /** The most Pepe has seen deposited in the channel. It never signs above it. Missing in old books. */
  deposited?: string;
  /** What Pepe paid here because the provider said earlier connections left it unpaid. Limited per channel. */
  carried?: string;
  /** When Pepe stopped using the channel because the provider claimed too much old debt (ms since 1970). */
  left?: string;
  /** Only while closed: true if only a "not found" says the open never landed, false once that is certain. */
  unproven?: boolean;
}

interface BookFile {
  version: 2;
  channels: Record<string, SavedChannel>;
}

const RANK: Record<ChannelStatus, number> = { pending: 0, open: 1, closing: 2, closed: 3 };

const max = (a: string, b: string) => (BigInt(a) >= BigInt(b) ? a : b);
const maxOf = (a?: string, b?: string) => (a === undefined ? b : b === undefined ? a : max(a, b));
/** Fields added later: left out of a record that does not have them. */
const LATER = ["deposited", "carried", "left"] as const;

/**
 * Two versions of one record become one: the larger `signed`, the later status
 * (a channel never goes back from closing to open, and only an unproven closed one opens again),
 * and every hash either side knows.
 */
export function mergeRecord(old: SavedChannel | undefined, next: SavedChannel): SavedChannel {
  if (!old) return next;
  const found = old.status === "closed" && old.unproven === true && next.status === "open";
  const out: SavedChannel = {
    ...old,
    ...next,
    signed: max(old.signed, next.signed),
    status: !found && RANK[old.status] > RANK[next.status] ? old.status : next.status,
    openTx: next.openTx ?? old.openTx,
    salt: next.salt ?? old.salt,
    closeTx: next.closeTx ?? old.closeTx,
    refundTx: next.refundTx ?? old.refundTx,
    createdAt: Math.min(old.createdAt, next.createdAt),
  };
  for (const k of LATER) {
    const v = maxOf(old[k], next[k]);
    if (v !== undefined) out[k] = v;
  }
  if (out.status !== "closed") delete out.unproven;
  return out;
}

/** Reads any earlier book into the current form, and drops every voucher secret it finds. */
export function migrateBook(raw: unknown): { book: BookFile; changed: boolean } {
  if (raw === undefined) return { book: { version: 2, channels: {} }, changed: false };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Pepe's channel book is not an object");
  const r = raw as { version?: unknown; channels?: unknown };
  // Written by a newer Pepe: reading it as empty would lose its channels at the next write.
  if (typeof r.version === "number" && r.version !== 2) throw new Error(`Pepe's channel book is version ${r.version}, and this Pepe reads version 2: update it, or use another data directory`);
  const records: unknown[] = r.version === 2 && r.channels && typeof r.channels === "object" ? Object.values(r.channels) : Object.values(r);
  let changed = r.version !== 2;
  const channels: Record<string, SavedChannel> = {};
  for (const x of records) {
    const o = x as Partial<SavedChannel> & { commitmentSecretHex?: unknown };
    if (!o || typeof o.channel !== "string" || typeof o.provider !== "string") {
      // Dropping it could lose a deposit. (In the oldest books, anything else in the file is not a record.)
      if (r.version === 2) throw new Error("Pepe's channel book has a record with no channel or no provider: repair the file, Pepe does not touch it");
      continue;
    }
    let pub = typeof o.commitmentPublicHex === "string" ? o.commitmentPublicHex : "";
    if ("commitmentSecretHex" in o) {
      // Up to v5 each record carried a copy of the voucher secret. Keep only its public key.
      if (!pub && typeof o.commitmentSecretHex === "string") pub = new CommitmentSigner(o.commitmentSecretHex).publicHex;
      changed = true;
    }
    const rec: SavedChannel = {
      channel: o.channel,
      provider: o.provider,
      commitmentPublicHex: pub,
      signed: typeof o.signed === "string" && /^\d+$/.test(o.signed) ? o.signed : "0",
      // Old books only held channels Pepe was using.
      status: o.status && o.status in RANK ? o.status : "open",
      createdAt: typeof o.createdAt === "number" ? o.createdAt : 0,
    };
    for (const k of ["openTx", "salt", "closeTx", "refundTx"] as const) if (typeof o[k] === "string" && o[k]) rec[k] = o[k];
    for (const k of LATER) if (typeof o[k] === "string" && /^\d+$/.test(o[k])) rec[k] = o[k];
    if (rec.status === "closed" && typeof o.unproven === "boolean") rec.unproven = o.unproven;
    if (typeof o.debt?.amount === "string" && /^\d+$/.test(o.debt.amount) && typeof o.debt.signed === "string") rec.debt = { amount: o.debt.amount, signed: o.debt.signed };
    channels[rec.channel] = mergeRecord(channels[rec.channel], rec);
  }
  return { book: { version: 2, channels }, changed };
}

export class ChannelBook {
  constructor(readonly file: string) {}

  /** Every record, oldest first. An old book is rewritten in the current form (without secrets) on first read. */
  all(): SavedChannel[] {
    let { book, changed } = migrateBook(readJson<unknown>(this.file));
    if (changed) book = this.change(() => {});
    return Object.values(book.channels).sort((a, b) => a.createdAt - b.createdAt);
  }

  get(channel: string): SavedChannel | undefined {
    return this.all().find((c) => c.channel === channel);
  }

  /** Adds or updates records. Never lowers `signed`, never moves a status back. */
  put(...recs: SavedChannel[]): void {
    this.change((ch) => {
      for (const r of recs) ch[r.channel] = mergeRecord(ch[r.channel], r);
    });
  }

  /** Changes fields of a record that exists. Status and `signed` follow the rules of `put`. */
  patch(channel: string, fields: Partial<SavedChannel>): SavedChannel | undefined {
    let out: SavedChannel | undefined;
    this.change((ch) => {
      const old = ch[channel];
      if (old) out = ch[channel] = mergeRecord(old, { ...old, ...fields });
    });
    return out;
  }

  /**
   * Writes down a channel about to be opened, unless another process got there first: with one already
   * open or in flight to the same provider, nothing is written and that one is returned.
   */
  claim(rec: SavedChannel): SavedChannel | undefined {
    let other: SavedChannel | undefined;
    this.change((ch) => {
      other = Object.values(ch).find((c) => c.provider === rec.provider && (c.status === "open" || c.status === "pending"));
      if (!other) ch[rec.channel] = rec;
    });
    return other;
  }

  /** Pepe signed `amount`: written before the voucher is sent. `carried`: how much of it pays for earlier connections. */
  raiseSigned(channel: string, amount: bigint, carried = 0n): void {
    if (carried === 0n) return void this.patch(channel, { signed: amount.toString() });
    this.change((ch) => {
      const old = ch[channel];
      if (old) ch[channel] = mergeRecord(old, { ...old, signed: amount.toString(), carried: (BigInt(old.carried ?? 0) + carried).toString() });
    });
  }

  /** Adds `delta` to what Pepe owes on `channel` (tokens it received and has not signed for yet). */
  addSigned(channel: string, delta: bigint): void {
    this.change((ch) => {
      const old = ch[channel];
      if (!old) return;
      const signed = (BigInt(old.signed) + delta).toString();
      // Two debts with no voucher in between are settled together.
      const before = old.debt?.signed === old.signed ? BigInt(old.debt.amount) : 0n;
      ch[channel] = { ...old, signed, debt: { amount: (before + delta).toString(), signed } };
    });
  }

  private change(fn: (channels: Record<string, SavedChannel>) => void): BookFile {
    return updateJson(this.file, (raw) => {
      const { book } = migrateBook(raw);
      fn(book.channels);
      return book;
    });
  }
}
