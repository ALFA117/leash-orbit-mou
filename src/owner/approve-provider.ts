/**
 * `pnpm approve-provider [G...]`: the OWNER (rule 0, the human's key) adds a provider
 * to channel-guard's allowlist. Pepe's own key cannot do this: attack 05 shows the
 * agent trying and channel-guard refusing it. The daily budget stays one number for
 * all providers together.
 *
 * With no address, it creates a second testnet provider (`lom-provider-2`, or `$LEASH_ID_PREFIX-provider-2`, funded by
 * friendbot, with a USDC trustline), saves its secret in .env.testnet.provider and its address
 * in deployments/testnet.json as `provider2`. An identity that already exists is reused, and
 * funded or given its trustline only if Horizon testnet shows it has none.
 *
 * It needs only the owner's key (`.env.testnet.owner`), never Pepe's: see src/owner/owner.ts.
 * The fee payer (FEE_PAYER_SECRET, else the owner's key as a G account) must exist: if it does
 * not, it says how to fund it before it creates or funds anything.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, secretsFile } from "../lib/config.ts";
import { verboseStack } from "../lib/cli.ts";
import { explain } from "../lib/explain.ts";
import { approveProvider, feePayerProblem, loadOwner, type OwnerActors } from "./owner.ts";

const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const USDC_ASSET = `USDC:${USDC_ISSUER}`;
const HORIZON = "https://horizon-testnet.stellar.org";
const stellar = (...args: string[]) => execFileSync("stellar", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The CLI's own error, in one line. */
const cliError = (e: unknown) => String((e as { stderr?: string }).stderr || (e as Error).message).trim().split("\n").pop()!;

interface HorizonAccount {
  balances: { asset_code?: string; asset_issuer?: string }[];
}

/** The account as Horizon testnet sees it, or undefined if it does not exist. */
async function horizonAccount(address: string): Promise<HorizonAccount | undefined> {
  const r = await fetch(`${HORIZON}/accounts/${address}`, { signal: AbortSignal.timeout(20_000) });
  if (r.status === 404) return undefined;
  if (!r.ok) throw new Error(`Horizon testnet answered ${r.status} for ${address}`);
  return (await r.json()) as HorizonAccount;
}

/** Horizon can trail friendbot and a new trustline by a ledger or two: ask a few times. */
async function waitFor(address: string, ok: (acc: HorizonAccount) => boolean): Promise<boolean> {
  for (let i = 0; i < 5; i++) {
    const acc = await horizonAccount(address);
    if (acc && ok(acc)) return true;
    await sleep(2_000);
  }
  return false;
}

/** friendbot is sometimes slow or down: up to 3 retries with a short backoff, then the exact command to run by hand. */
async function ensureFunded(name: string, address: string): Promise<void> {
  if (await horizonAccount(address)) return;
  let last = "";
  for (let retry = 0; retry <= 3; retry++) {
    if (retry) {
      console.error(`· friendbot has not funded ${name} yet: retry ${retry} of 3 in ${retry * 5} s`);
      await sleep(retry * 5_000);
    }
    try {
      stellar("keys", "fund", name, "--network", "testnet");
      if (await waitFor(address, () => true)) return;
      last = "the account did not appear on Horizon testnet";
    } catch (e) {
      last = cliError(e);
      if (await horizonAccount(address)) return; // funded meanwhile
    }
  }
  throw new Error(
    `could not fund the identity ${name} (${address}) on testnet: friendbot failed 4 times (${last}).\n` +
      `Wait a minute, run  stellar keys fund ${name} --network testnet  and then  pnpm approve-provider  again.`,
  );
}

const trustsUsdc = (acc: HorizonAccount) => acc.balances.some((b) => b.asset_code === "USDC" && b.asset_issuer === USDC_ISSUER);

async function ensureTrustline(name: string, address: string): Promise<void> {
  const acc = await horizonAccount(address);
  if (acc && trustsUsdc(acc)) return;
  try {
    stellar("tx", "new", "change-trust", "--line", USDC_ASSET, "--source", name, "--network", "testnet");
  } catch (e) {
    throw new Error(`change-trust for ${name} failed: ${cliError(e)}`);
  }
  if (!(await waitFor(address, trustsUsdc))) {
    throw new Error(
      `${name} (${address}) still has no USDC trustline on testnet. Run  stellar tx new change-trust --line ${USDC_ASSET} --source ${name} --network testnet  and then  pnpm approve-provider  again.`,
    );
  }
}

async function secondProvider(): Promise<string> {
  // deploy-testnet.sh passes LEASH_ID_PREFIX (default lom), so two deployments on one machine keep apart.
  const name = `${process.env.LEASH_ID_PREFIX || "lom"}-provider-2`;
  let provider: string;
  try {
    provider = stellar("keys", "address", name);
  } catch {
    stellar("keys", "generate", name);
    provider = stellar("keys", "address", name);
  }
  await ensureFunded(name, provider);
  await ensureTrustline(name, provider);
  const envFile = secretsFile("provider");
  if (!readFileSync(envFile, "utf8").includes("PROVIDER2_SECRET=")) {
    appendFileSync(envFile, `PROVIDER2_SECRET=${stellar("keys", "show", name)}\n`, { mode: 0o600 });
  }
  const depFile = join(ROOT, "deployments", "testnet.json");
  const dep = JSON.parse(readFileSync(depFile, "utf8")) as Record<string, unknown>;
  dep.provider2 = provider;
  writeFileSync(depFile, JSON.stringify(dep, null, 2) + "\n");
  console.error(`· second provider ${provider} (funded, USDC trustline)`);
  return provider;
}

const args = process.argv.slice(2).filter((x) => x !== "--");
if (args.length > 1 || args[0]?.startsWith("-")) {
  console.error(`approve-provider: it takes one address or nothing, got ${args.join(" ")}. To simulate: pnpm run owner approve <G...> --dry-run`);
  process.exit(2);
}
let o: OwnerActors | undefined;
try {
  o = loadOwner();
  const problem = await feePayerProblem(o);
  if (problem) {
    console.error(`approve-provider: ${problem}`);
    process.exit(1);
  }
  const provider = args[0] || (await secondProvider());
  const r = await approveProvider(o, provider);
  if (!r.tx) {
    console.log(r.what);
    process.exit(0);
  }
  console.log(`approved ${provider} by the owner in ${r.tx.hash}`);
} catch (e) {
  const { by, detail } = explain(e, o?.dep.channelGuard ?? "");
  console.error(`approve-provider: ${by === "client" ? detail : `${by}: ${detail}`}`);
  verboseStack(e);
  process.exit(1);
}
