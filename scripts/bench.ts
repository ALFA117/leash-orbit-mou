/**
 * Voucher bytes: RPC simulation versus a local build.
 *
 *   pnpm exec tsx scripts/bench.ts [CHANNEL_ID] [--n 50]
 *
 * Keyless and read-only: it simulates a live one-way channel's
 * `prepare_commitment(amount)` on Soroban RPC N times, builds and signs the same
 * commitment locally N times with `commitmentBytes` from src/lib/channel.ts, prints
 * median and p95 for each, and checks the two byte strings are equal.
 * The default channel is the one interop/sak/demo.ts opened (interop/sak/result-testnet.json).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Account, Contract, Keypair, StrKey, TransactionBuilder, nativeToScVal, rpc, scValToNative } from "@stellar/stellar-sdk";
import { commitmentBytes } from "../src/lib/channel.ts";
import { ROOT } from "../src/lib/config.ts";

const RPC_URL = process.env.BENCH_RPC_URL ?? "https://soroban-testnet.stellar.org";
const PASSPHRASE = "Test SDF Network ; September 2015";
/** The SDK's null account: simulations need a source, not a key. */
const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const AMOUNT = 1_234_567n;

function args(): { channel: string; n: number } {
  const argv = process.argv.slice(2);
  let channel: string | undefined;
  let n = 50;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--n") {
      n = Number(argv[++i]);
    } else if (a && !a.startsWith("--")) {
      channel = a;
    }
  }
  if (!Number.isInteger(n) || n < 1) throw new Error("--n must be a positive integer");
  if (!channel) {
    const file = join(ROOT, "interop", "sak", "result-testnet.json");
    if (!existsSync(file)) throw new Error("pass a channel ID, or run the interop/sak demo first");
    channel = (JSON.parse(readFileSync(file, "utf8")) as { channel?: { address?: string } }).channel?.address;
  }
  if (!channel || !StrKey.isValidContract(channel)) throw new Error(`not a contract ID: ${channel}`);
  return { channel, n };
}

function stats(ms: number[]): { median: number; p95: number } {
  const s = [...ms].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] ?? NaN;
  return { median: at(0.5), p95: at(0.95) };
}

async function main(): Promise<void> {
  const { channel, n } = args();
  const server = new rpc.Server(RPC_URL);
  const source = new Account(NULL_ACCOUNT, "0");

  const remote: number[] = [];
  let remoteBytes: Buffer | undefined;
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    const tx = new TransactionBuilder(source, { fee: "100", networkPassphrase: PASSPHRASE })
      .addOperation(new Contract(channel).call("prepare_commitment", nativeToScVal(AMOUNT, { type: "i128" })))
      .setTimeout(60)
      .build();
    const sim = await server.simulateTransaction(tx);
    remote.push(performance.now() - t0);
    if (rpc.Api.isSimulationError(sim) || !sim.result) throw new Error(`simulation failed: ${rpc.Api.isSimulationError(sim) ? sim.error : "no result"}`);
    const bytes = Buffer.from(scValToNative(sim.result.retval) as Uint8Array);
    if (remoteBytes && !remoteBytes.equals(bytes)) throw new Error("the RPC returned different bytes for the same amount");
    remoteBytes = bytes;
  }

  const signer = Keypair.random(); // throwaway: only the signing time matters
  const local: number[] = [];
  let localBytes: Buffer | undefined;
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    const bytes = commitmentBytes(channel, AMOUNT, PASSPHRASE);
    signer.sign(bytes);
    local.push(performance.now() - t0);
    localBytes = bytes;
  }

  const r = stats(remote);
  const l = stats(local);
  const same = !!remoteBytes && !!localBytes && remoteBytes.equals(localBytes);
  const fmt = (x: number) => x.toFixed(3).padStart(10);
  console.log(`Voucher commitment bytes, ${new Date().toISOString()} (Stellar testnet)`);
  console.log(`RPC: ${RPC_URL}`);
  console.log(`channel: ${channel}, amount: ${AMOUNT}, runs: ${n} each\n`);
  console.log(`${"method".padEnd(44)}${"median ms".padStart(10)}${"p95 ms".padStart(10)}`);
  console.log(`${"simulate prepare_commitment (RPC)".padEnd(44)}${fmt(r.median)}${fmt(r.p95)}`);
  console.log(`${"commitmentBytes + ed25519 sign (local)".padEnd(44)}${fmt(l.median)}${fmt(l.p95)}`);
  console.log(`\nsimulated bytes equal local bytes: ${same ? "yes" : "NO"} (${localBytes?.length ?? 0} bytes)`);
  if (r.median > 0 && l.median > 0) console.log(`local is ~${Math.round(r.median / l.median)}x faster at the median`);
  if (!same) process.exitCode = 1;
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
