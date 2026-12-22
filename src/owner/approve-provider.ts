/**
 * `pnpm approve-provider [G...]`: the OWNER (rule 0, the human's key) adds a provider
 * to channel-guard's allowlist. Pepe's own key cannot do this: attack 05 shows the
 * agent trying and channel-guard refusing it. The daily budget stays one number for
 * all providers together.
 *
 * With no address, it creates a second testnet provider (`lom-provider-2`, funded by
 * friendbot, with a USDC trustline), saves its secret in .env.testnet.provider and its address
 * in deployments/testnet.json as `provider2`. An identity that already exists is reused, and
 * funded or given its trustline only if Horizon testnet shows it has none.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Address, xdr } from "@stellar/stellar-sdk";
import { ROOT, secretsFile } from "../lib/config.ts";
import { loadActors } from "../lib/actors.ts";

const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const USDC_ASSET = `USDC:${USDC_ISSUER}`;
const HORIZON = "https://horizon-testnet.stellar.org";
const a = loadActors();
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
  const name = "lom-provider-2";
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

try {
  const provider = process.argv[2] || (await secondProvider());
  const rule = xdr.ScVal.scvU32(a.dep.agentRuleId);
  const account = new Address(a.dep.pepeAccount).toScVal();
  const params = (await a.sb.read(a.dep.channelGuard, "params", rule, account)) as { providers: string[] };
  const current = params.providers.map(String);
  if (current.includes(provider)) {
    console.log(`already approved: ${current.join(", ")}`);
    process.exit(0);
  }
  const next = [...current, provider];
  console.error(`· owner signs set_providers: ${next.length} providers`);
  const tx = await a.sb.invoke(
    a.dep.channelGuard,
    "set_providers",
    [xdr.ScVal.scvVec(next.map((p) => new Address(p).toScVal())), rule, account],
    a.owner,
  );
  console.log(`approved ${provider} by the owner in ${tx.hash}`);
} catch (e) {
  console.error(`approve-provider: ${(e as Error).message}`);
  process.exit(1);
}
