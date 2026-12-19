/** `pnpm try-public open random 0.1 12`: the live "try to break it" check, from the command line. */
import { readFileSync } from "node:fs";
import { parseTry, tryPay } from "../src/live/try.ts";

const [action = "open", to = "random", usdc = "0.1", wait = "12", key = "pinned"] = process.argv.slice(2);
const base = JSON.parse(readFileSync(new URL("../deployments/testnet.json", import.meta.url), "utf8"));
const pub = JSON.parse(readFileSync(new URL("../deployments/public-pepe.json", import.meta.url), "utf8"));
const r = await tryPay(base, pub, parseTry({ action, to, usdc, wait, key }));
console.log(`${r.allowed ? "ALLOWED" : "BLOCKED"}  ${r.by}\n  ${r.detail}\n  ${r.ms} ms`);
