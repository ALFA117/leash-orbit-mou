/**
 * Small local state files. Several processes may share one data directory
 * (`pnpm demo` and `pnpm gateway` run side by side on the same `data/`), so:
 *
 * - a write goes to a temporary file with a name of its own and then replaces
 *   the file in one rename: a reader sees the old file or the new one, never half of one;
 * - every write, and every read-change-write (`updateJson`), holds an exclusive
 *   lock file, so one process never overwrites what another one just wrote.
 *
 * Holding the lock takes milliseconds. A lock left behind by a process that died
 * while holding it is taken over once that process is gone, or after STALE_LOCK_MS
 * (EMPTY_LOCK_MS when it died, or the disk filled up, before it wrote its name in it).
 */
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";

/** How long a writer waits for another process to release the lock. */
const LOCK_WAIT_MS = 10_000;
/** A lock this old was left by a process that died while holding it. */
const STALE_LOCK_MS = 30_000;
/** A lock with nothing in it: its text is written right after the file is created, so this is long enough. */
const EMPTY_LOCK_MS = 1_000;

export function readJson<T>(file: string): T | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  try {
    return JSON.parse(text) as T;
  } catch (e) {
    throw new Error(`${file} is not valid JSON (${(e as Error).message})`);
  }
}

export function writeJson(file: string, data: unknown): void {
  withFileLock(file, () => replace(file, data));
}

/** Reads the file, lets `change` compute the new content, and writes it, with no other writer in between. */
export function updateJson<T>(file: string, change: (current: unknown) => T): T {
  return withFileLock(file, () => {
    const next = change(readJson<unknown>(file));
    replace(file, next);
    return next;
  });
}

/** Lock files this process holds, with how many calls hold each (a holder may write again). */
const held = new Map<string, number>();

/** Runs `fn` while this process holds `file`'s exclusive lock. */
export function withFileLock<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`;
  const depth = held.get(lock) ?? 0;
  if (depth === 0) {
    mkdirSync(dirname(file), { recursive: true });
    const token = acquire(lock);
    held.set(lock, 1);
    try {
      return fn();
    } finally {
      held.delete(lock);
      release(lock, token);
    }
  }
  held.set(lock, depth + 1);
  try {
    return fn();
  } finally {
    held.set(lock, depth);
  }
}

function replace(file: string, data: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  // A name of its own: two writers sharing one ".tmp" renamed each other's half-written files.
  const tmp = `${file}.${process.pid}-${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

function acquire(lock: string): string {
  const token = `${process.pid} ${Date.now()} ${randomBytes(6).toString("hex")}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (let pause = 1; ; pause = Math.min(pause * 2, 25)) {
    try {
      const fd = openSync(lock, "wx", 0o600);
      try {
        writeSync(fd, token);
      } catch (e) {
        // The disk is full: an empty lock left here would block every writer.
        rmSync(lock, { force: true });
        throw e;
      } finally {
        closeSync(fd);
      }
      return token;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const seen = stale(lock);
    if (seen !== undefined) {
      // Only remove the lock that was judged stale, not one another process took meanwhile.
      if (readOr(lock) === seen) rmSync(lock, { force: true });
      continue;
    }
    if (Date.now() > deadline) throw new Error(`another process has held ${lock} for over ${LOCK_WAIT_MS / 1000} s`);
    sleep(pause);
  }
}

function release(lock: string, token: string): void {
  // Leave a lock alone that is no longer ours (taken over as stale while this process was stuck).
  if (readOr(lock) === token) rmSync(lock, { force: true });
}

/** The lock's content if it was left by a process that is gone, else undefined. */
function stale(lock: string): string | undefined {
  const text = readOr(lock);
  if (text === undefined) return undefined; // released meanwhile: try again
  const [pid, at] = text.split(" ").map(Number);
  // Created but not written yet, or written by something else: judge by the file's age.
  const since = pid && at ? at : mtime(lock);
  if (Date.now() - since > (text === "" ? EMPTY_LOCK_MS : STALE_LOCK_MS)) return text;
  // This process holds no lock while it waits for one (locks are taken synchronously), so its own pid means a dead holder.
  return pid && (pid === process.pid || !alive(pid)) ? text : undefined;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readOr(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function mtime(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return Date.now();
  }
}

const pauseCell = new Int32Array(new SharedArrayBuffer(4));
/** Blocks for a few milliseconds. Writes are synchronous so that a voucher is on disk before it is sent. */
function sleep(ms: number): void {
  Atomics.wait(pauseCell, 0, 0, ms);
}
