/**
 * `pnpm approve-provider [G...]`: the OWNER (rule 0, the human's key) adds a provider
 * to channel-guard's allowlist. Pepe's own key cannot do this: attack 05 shows the
 * agent trying and channel-guard refusing it. The daily budget stays one number for
 * all providers together.
 *
 * With no address, it creates a second testnet provider (`lom-provider-2`, funded by
 * friendbot, with a USDC trustline), saves its secret in .env.testnet.provider and its address
 * in deployments/testnet.json as `provider2`.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Address, xdr } from "@stellar/stellar-sdk";
import { ROOT, secretsFile } from "../lib/config.ts";
import { loadActors } from "../lib/actors.ts";

const USDC_ASSET = "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const a = loadActors();
const stellar = (...args: string[]) => execFileSync("stellar", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let provider = process.argv[2];
if (!provider) {
  const name = "lom-provider-2";
  try {
    provider = stellar("keys", "address", name);
  } catch {
    stellar("keys", "generate", name, "--network", "testnet", "--fund");
    provider = stellar("keys", "address", name);
  }
  try {
    stellar("tx", "new", "change-trust", "--line", USDC_ASSET, "--source", name, "--network", "testnet");
  } catch {
    /* trustline already there */
  }
  const envFile = secretsFile("provider");
  if (!readFileSync(envFile, "utf8").includes("PROVIDER2_SECRET=")) {
    appendFileSync(envFile, `PROVIDER2_SECRET=${stellar("keys", "show", name)}\n`, { mode: 0o600 });
  }
  const depFile = join(ROOT, "deployments", "testnet.json");
  const dep = JSON.parse(readFileSync(depFile, "utf8")) as Record<string, unknown>;
  dep.provider2 = provider;
  writeFileSync(depFile, JSON.stringify(dep, null, 2) + "\n");
  console.error(`· second provider ${provider} (funded, USDC trustline)`);
}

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
