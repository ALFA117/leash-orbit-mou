/**
 * Preloaded (`node --import tsx --import ./test/owner-only-disk.ts <cli>`) by the owner CLI tests.
 * Not a test file itself (the runner takes test/*.test.ts).
 *
 * Every read of a secrets file (`.env*`) or a deployment file goes to a fake disk instead of the
 * real one, and its path is logged. OWNER_ONLY_DISK is JSON: { files: { <path suffix>: <content> },
 * log: <file to append the paths to> }. Every other read (node_modules, the sources) is untouched.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const { files, log } = JSON.parse(process.env.OWNER_ONLY_DISK ?? "{}") as { files: Record<string, string>; log: string };
const realRead = fs.readFileSync;
const realExists = fs.existsSync;
const realAppend = fs.appendFileSync;
const watched = (p: unknown) => typeof p === "string" && (/\/\.env/.test(p) || /\/deployments\//.test(p));
const find = (p: string) => Object.keys(files).find((suffix) => p.endsWith(`/${suffix}`));

(fs as { readFileSync: unknown }).readFileSync = (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
  if (!watched(p)) return (realRead as (...a: unknown[]) => unknown)(p, ...rest);
  realAppend(log, `read ${String(p)}\n`);
  const name = find(String(p));
  if (name === undefined) throw Object.assign(new Error(`ENOENT: no such file, open '${String(p)}'`), { code: "ENOENT" });
  return files[name];
};
(fs as { existsSync: unknown }).existsSync = (p: fs.PathLike) => {
  if (!watched(p)) return realExists(p);
  realAppend(log, `exists ${String(p)}\n`);
  return find(String(p)) !== undefined;
};
// config.ts imports these by name: this updates those bindings before it loads.
syncBuiltinESMExports();
