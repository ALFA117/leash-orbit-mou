/**
 * Finishes a demo run that stopped half way, from its run file in data/.
 *
 *   pnpm run recover -- data/run-<time>.json            # refund the channel to the wallet
 *   pnpm run recover -- data/run-<time>.json --sweep    # ... then empty the wallet and sell the USDC back to XLM
 *
 * The agent (its own rule, signed through Smart Account Kit) closes and
 * refunds the channel, both allowed by channel-guard. With --sweep the owner
 * (rule 0) moves the wallet's USDC to the fee payer, and the fee payer sells
 * all its USDC back on the testnet DEX, so no testnet USDC is left stranded.
 * A v6 run's fresh merchant sells the payment it received back too.
 * Older run files without addresses take --wallet <C...>, --rule <id> and
 * --channel <C...>.
 */
import { resolve } from "node:path";
import { Keypair, rpc } from "@stellar/stellar-sdk";
import { horizonSuccessful, usdc } from "./src/chain.ts";
import { sellAllUsdc } from "./src/funding.ts";
import { attachWallet, createKit, selectedEd25519 } from "./src/kit.ts";
import { recoverChannel, sweepWallet, tokenBalance, type RecoverContext } from "./src/recover.ts";
import { readRunState, writeRunState } from "./src/state.ts";
import { DEFAULT_TARGET_FILE, loadTarget } from "./src/target.ts";

const OWNER_RULE = 0;
const log = (msg: string) => console.log(msg);

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const file = argv.find((a) => !a.startsWith("--") && a.endsWith(".json"));
  if (!file) throw new Error("usage: pnpm run recover -- data/run-<time>.json [--sweep] [--wallet C...] [--rule N] [--channel C...]");
  const runFile = resolve(file);
  const state = readRunState(runFile);
  const target = loadTarget(state.targetFile ?? DEFAULT_TARGET_FILE, state.paramsVersion);
  const wallet = flag(argv, "--wallet") ?? state.wallet;
  const ruleFlag = flag(argv, "--rule");
  const agentRule = ruleFlag !== undefined ? Number(ruleFlag) : state.agentRule;
  const channel = flag(argv, "--channel") ?? state.channel;
  const sweep = argv.includes("--sweep");

  const server = new rpc.Server(target.rpcUrl);
  const feePayer = Keypair.fromSecret(state.feePayer);
  const owner = Keypair.fromSecret(state.owner);
  const agent = Keypair.fromSecret(state.agent);
  const hashes: string[] = [];

  if (wallet) {
    const kit = createKit({ rpcUrl: target.rpcUrl, networkPassphrase: target.networkPassphrase, feePayer });
    attachWallet(kit, wallet, `ed25519:${Buffer.from(owner.rawPublicKey()).toString("hex")}`);
    kit.externalSigners.addEd25519FromSecret(owner.secret());
    kit.externalSigners.addEd25519FromSecret(agent.secret());
    const ctx: RecoverContext = { kit, server, target, feePayer, wallet, log };

    if (channel) {
      if (agentRule === undefined) throw new Error("the run file has a channel but no agent rule; pass --rule <id>");
      log(`channel ${channel} (agent rule ${agentRule})`);
      const r = await recoverChannel(ctx, channel, selectedEd25519(Buffer.from(agent.rawPublicKey())), agentRule, true);
      for (const s of [r.closeStart, r.refund]) if (s) hashes.push(s.hash);
      writeRunState(runFile, { ...state, channelRecovered: true });
    }
    log(`wallet ${wallet} holds ${usdc(await tokenBalance(server, target, wallet))} USDC`);

    if (sweep) {
      const swept = await sweepWallet(ctx, selectedEd25519(Buffer.from(owner.rawPublicKey())), OWNER_RULE);
      if (swept) {
        hashes.push(swept.hash);
        log(`  tx ${swept.hash}  (owner: wallet -> fee payer, ${usdc(swept.amount)} USDC)`);
      }
    }
  } else {
    log("the run stopped before a wallet existed");
  }

  if (sweep) {
    const sold = await sellAllUsdc(feePayer, target.networkPassphrase);
    if (sold) {
      hashes.push(sold.hash);
      log(`  tx ${sold.hash}  (fee payer: sell ${usdc(sold.sold)} USDC back to XLM on the testnet DEX)`);
    } else {
      log("  the fee payer holds no USDC");
    }
    if (state.merchant) {
      const merchantSold = await sellAllUsdc(Keypair.fromSecret(state.merchant), target.networkPassphrase);
      if (merchantSold) {
        hashes.push(merchantSold.hash);
        log(`  tx ${merchantSold.hash}  (merchant: sell ${usdc(merchantSold.sold)} USDC back to XLM on the testnet DEX)`);
      } else {
        log("  the merchant holds no USDC");
      }
    }
  }

  for (const h of hashes) log(`  ${(await horizonSuccessful(h)) ? "ok " : "BAD"} ${h}`);
  log(hashes.length ? "done" : "nothing to recover");
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? (e.stack ?? e.message) : e);
  process.exitCode = 1;
});
