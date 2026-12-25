// Recomputes, from a recorded channel open, the address channel-guard predicted for the new channel,
// and compares it with the address the deposit was signed for and the contract the factory deployed.
// channel-guard does the same sum on-chain (contracts/channel-guard/src/guard.rs, `channel_address`):
// the factory address, the account and the salt fix the channel's address before it exists.
// Read-only: one getTransaction call to Soroban RPC, or two GETs to Horizon for txs older than RPC keeps
// (about 7 days). It signs nothing and needs no keys.
//
//   pnpm predict-channel 6b9b2fc8e599e1382065503adc804ebca57f307a797cb7518eebc33f7c2ccac6
//   RPC_URL=... HORIZON_URL=... NETWORK_PASSPHRASE="..." pnpm predict-channel <tx hash>   (another network)
//
// Exit code 1 if the three addresses differ or the tx is not a successful factory.open.
import { Networks, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { channelAddress } from "../src/lib/channel.ts";
import { describeError, verboseStack } from "../src/lib/cli.ts";

type Val = { bytes?: string; address?: string; i128?: string };
type Call = { contract_address: string; function_name: string; args: Val[] };
type Invocation = { function: { contract_fn?: Call }; sub_invocations: Invocation[] };

const hashArg = process.argv[2];
if (!hashArg || !/^[0-9a-f]{64}$/i.test(hashArg)) {
  console.error("usage: pnpm predict-channel <64-hex tx hash of a factory.open>");
  process.exit(1);
}
const RPC = process.env.RPC_URL ?? "https://soroban-testnet.stellar.org";
const HORIZON = process.env.HORIZON_URL ?? "https://horizon-testnet.stellar.org";

/** The XDR objects of this SDK version print as plain JSON; bytes become hex. */
const plain = (o: unknown) =>
  JSON.parse(JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v)));

interface Loaded {
  env: { tx?: { tx?: { operations?: { body?: { invoke_host_function?: { host_function?: { invoke_contract?: Call }; auth?: { root_invocation: Invocation }[] } } }[] } } };
  when: string;
  /** What the factory returned (RPC only). */
  deployed?: string;
  /** Where the USDC went, as Horizon records it. */
  credited?: string;
  source: string;
}

/** RPC first (it has the return value); it keeps only about 7 days, so older txs come from Horizon. */
async function load(hash: string): Promise<Loaded> {
  const tx = await new rpc.Server(RPC).getTransaction(hash);
  if (tx.status === rpc.Api.GetTransactionStatus.SUCCESS) {
    return {
      env: plain(tx.envelopeXdr),
      when: `ledger ${tx.ledger}, ${new Date(tx.createdAt * 1000).toISOString()}`,
      deployed: tx.returnValue ? String(scValToNative(tx.returnValue)) : undefined,
      source: "Soroban RPC",
    };
  }
  if (tx.status === rpc.Api.GetTransactionStatus.FAILED) throw new Error(`tx ${hash} failed on-chain`);
  const h = await fetch(`${HORIZON}/transactions/${hash}`);
  if (!h.ok) throw new Error(`tx ${hash}: not on RPC (${tx.status}) and Horizon answered ${h.status}`);
  const t = (await h.json()) as { successful: boolean; ledger: number; created_at: string; envelope_xdr: string };
  if (!t.successful) throw new Error(`tx ${hash} failed on-chain`);
  const ops = (await fetch(`${HORIZON}/transactions/${hash}/operations`).then((r) => r.json())) as {
    _embedded: { records: { asset_balance_changes?: { type: string; to?: string }[] }[] };
  };
  const credited = ops._embedded.records[0]?.asset_balance_changes?.find((c) => c.type === "transfer")?.to;
  return { env: plain(xdr.TransactionEnvelope.fromXDR(t.envelope_xdr, "base64")), when: `ledger ${t.ledger}, ${t.created_at}`, credited, source: "Horizon" };
}

let loaded: Loaded;
try {
  loaded = await load(hashArg);
} catch (e) {
  // One line (for example a network error reaching RPC or Horizon); VERBOSE=1 adds the stack.
  console.error(`predict-channel: ${describeError(e)}`);
  verboseStack(e);
  process.exit(1);
}
const env = loaded.env;
const op = env.tx?.tx?.operations?.[0]?.body?.invoke_host_function;
const open = op?.host_function?.invoke_contract;
if (open?.function_name !== "open") {
  console.error("not a factory.open call");
  process.exit(1);
}
const [salt, token, from] = open.args;
if (!salt?.bytes || !token?.address || !from?.address) {
  console.error("unexpected factory.open arguments");
  process.exit(1);
}

/** The deposit: token.transfer(from, channel, amount) somewhere in the signed auth tree. */
function findDeposit(n: Invocation): string | undefined {
  const c = n.function.contract_fn;
  if (c && c.contract_address === token?.address && c.function_name === "transfer" && c.args[0]?.address === from?.address) return c.args[1]?.address;
  for (const s of n.sub_invocations) {
    const found = findDeposit(s);
    if (found) return found;
  }
  return undefined;
}
const roots = (op?.auth ?? []).map((a) => a.root_invocation);
const signedFor = roots.map(findDeposit).find(Boolean);
const predicted = channelAddress(open.contract_address, from.address, Buffer.from(salt.bytes, "hex"), process.env.NETWORK_PASSPHRASE ?? Networks.TESTNET);
const { deployed, credited } = loaded;

console.log(`tx         ${hashArg} (${loaded.when}, from ${loaded.source})`);
console.log(`factory    ${open.contract_address}`);
console.log(`account    ${from.address}`);
console.log(`salt       ${salt.bytes}`);
console.log(`predicted  ${predicted}   (from factory, account and salt, as channel-guard computes it)`);
console.log(`signed-for ${signedFor ?? "(no deposit found in the auth tree)"}   (where the account signed the deposit to go)`);
if (deployed) console.log(`deployed   ${deployed}   (the contract the factory created and returned)`);
if (credited) console.log(`credited   ${credited}   (where the USDC landed, per Horizon; RPC no longer has the return value)`);
const landed = deployed ?? credited;
const same = predicted === signedFor && predicted === landed;
console.log(same ? "all three match" : "MISMATCH");
process.exit(same ? 0 : 1);
