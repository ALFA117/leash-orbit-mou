/**
 * channel-guard on a standard Smart Account Kit wallet, end to end on Stellar testnet.
 *
 *   pnpm run demo                                   # channel-guard v5 (targets/v5-testnet.json)
 *   pnpm run demo -- --target targets/v6.json       # channel-guard v6, with a real merchant payment
 *   pnpm run demo -- --out result-mine.json         # where a passing run writes its result
 *   pnpm run demo -- --leave-open                   # stop with the channel open (try `pnpm run recover`)
 *
 * Every key is fresh. Secrets and the run's progress go to data/ (gitignored).
 * A passing run on the default target writes result-testnet.json; see
 * resultFile in src/target.ts for the other cases.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { randomBytes } from "node:crypto";
import { Address, Keypair, Operation, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { PACKAGE_DIR, resultFile, runFlags, targetFromArgs, type GuardTarget } from "./src/target.ts";
import { expectedDirectTransferCode, merchantOverLimitCheck, verdict, type Verdict } from "./src/expect.ts";
import { buildCall, sakSubmit } from "./src/submit.ts";
import { recoverChannel, tokenBalance, type RecoverContext } from "./src/recover.ts";
import { writeRunState, type RunState } from "./src/state.ts";
import { guardParamsScVal } from "./src/guard-params.ts";
import {
  contractErrors,
  contractWasmHash,
  entryAddress,
  explorerContract,
  explorerTx,
  horizonSuccessful,
  invokeAsSource,
  readContract,
  usdc,
} from "./src/chain.ts";
import { addUsdcTrustline, friendbot, trustlineAndBuyExactUsdc, usdcAsset, USDC_ISSUER_TESTNET } from "./src/funding.ts";
import {
  SAK_TESTNET,
  attachWallet,
  createKit,
  deployWallet,
  ed25519ContractSigner,
  selectedEd25519,
  signEntryAsRule,
} from "./src/kit.ts";

const OWNER_RULE = 0;
const WALLET_FUNDING = 10_000_000n; // 1 USDC
const CHANNEL_DEPOSIT = 1_000_000n; // 0.1 USDC
const DAILY_LIMIT = 10_000_000n; // 1 USDC
const MAX_REFUND_WAIT = 120;
const REFUND_WAIT = 12;
const DIRECT_AMOUNT = 100_000n; // 0.01 USDC
const MAX_XLM_FOR_USDC = "100"; // cap on what the 1 USDC may cost on the testnet DEX

interface TxRecord {
  step: string;
  hash: string;
  link: string;
  ledger?: number;
  horizonSuccessful?: boolean;
}

const txs: TxRecord[] = [];
const log = (msg: string) => console.log(msg);

function record(step: string, hash: string, ledger?: number, quiet = false): void {
  txs.push({ step, hash, link: explorerTx(hash), ledger });
  if (!quiet) log(`  tx ${hash}  (${step})`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const fileTarget = targetFromArgs(argv);
  const flags = runFlags(argv);
  const server = new rpc.Server(fileTarget.rpcUrl);
  const pass = fileTarget.networkPassphrase;
  const startedAt = new Date().toISOString();
  log(`channel-guard v${fileTarget.paramsVersion} ${fileTarget.channelGuard} on a Smart Account Kit wallet (Stellar testnet, ${startedAt})`);

  // The issuer we buy from must be the asset behind the target's USDC SAC.
  const sacFromIssuer = usdcAsset().contractId(pass);
  if (sacFromIssuer !== fileTarget.usdc) throw new Error(`USDC:${USDC_ISSUER_TESTNET} is ${sacFromIssuer}, not the target's ${fileTarget.usdc}`);

  // ---------------------------------------------------------------- fresh keys
  const feePayer = Keypair.random(); // sources transactions, pays fees, buys the USDC
  const provider = Keypair.random();
  const owner = Keypair.random();
  const agent = Keypair.random();
  const voucher = Keypair.random(); // signs the agent's vouchers; only its public key goes on chain
  // A real account with a USDC trustline, so a transfer to it reaches the guard
  // (to an address with no trustline the token itself fails first, #13).
  const strangerKp = Keypair.random();
  const stranger = strangerKp.publicKey();
  // v6 with freshMerchant: our own merchant goes first in the rule's merchants, so the
  // demo can pay it for real without touching anyone else's account.
  const merchant = fileTarget.paramsVersion === 6 && fileTarget.freshMerchant ? Keypair.random() : undefined;
  const target: GuardTarget = merchant ? { ...fileTarget, merchants: [merchant.publicKey(), ...fileTarget.merchants] } : fileTarget;
  const dataDir = join(PACKAGE_DIR, "data");
  mkdirSync(dataDir, { recursive: true });
  const runFile = join(dataDir, `run-${startedAt.replace(/[:.]/g, "-")}.json`);
  const state: RunState = {
    note: "Testnet only. Gitignored. If the run stopped half way: pnpm run recover -- <this file> [--sweep]",
    targetFile: target.file,
    paramsVersion: target.paramsVersion,
    feePayer: feePayer.secret(),
    provider: provider.secret(),
    owner: owner.secret(),
    agent: agent.secret(),
    voucher: voucher.secret(),
    ...(merchant ? { merchant: merchant.secret() } : {}),
  };
  const save = (patch: Partial<RunState>) => writeRunState(runFile, Object.assign(state, patch));
  save({});
  log(`fresh keys saved to ${relative(PACKAGE_DIR, runFile)} (gitignored)`);
  const hex = (k: Keypair) => Buffer.from(k.rawPublicKey()).toString("hex");

  // ---------------------------------------------------------------- money
  log("\n1. Fund fresh testnet accounts");
  await Promise.all([friendbot(feePayer.publicKey()), friendbot(provider.publicKey()), friendbot(stranger), ...(merchant ? [friendbot(merchant.publicKey())] : [])]);
  const buy = await trustlineAndBuyExactUsdc(feePayer, pass, WALLET_FUNDING, MAX_XLM_FOR_USDC);
  record("fee payer: USDC trustline and strict-receive path payment XLM -> exactly 1 USDC on the testnet DEX", buy.hash);
  log(`  bought ${usdc(buy.received ?? 0n)} USDC`);
  const providerLine = await addUsdcTrustline(provider, pass);
  record("provider: USDC trustline", providerLine.hash);
  const strangerLine = await addUsdcTrustline(strangerKp, pass);
  record("stranger: USDC trustline (never approved, never paid)", strangerLine.hash);
  if (merchant) {
    const merchantLine = await addUsdcTrustline(merchant, pass);
    record("merchant: USDC trustline", merchantLine.hash);
  }

  // ---------------------------------------------------------------- wallet
  log("\n2. Create a canonical OpenZeppelin v0.8.0 smart account (Smart Account Kit bindings), owner = Ed25519 key");
  const kitOpts = { rpcUrl: target.rpcUrl, networkPassphrase: pass, feePayer };
  const deployed = await deployWallet(kitOpts, owner);
  const wallet = deployed.contractId;
  save({ wallet });
  record("deploy the smart account (owner Ed25519 signer on SAK's canonical verifier)", deployed.hash);
  const walletWasm = await contractWasmHash(server, wallet);
  if (walletWasm !== SAK_TESTNET.accountWasmHash) throw new Error(`wallet runs ${walletWasm}, not the canonical ${SAK_TESTNET.accountWasmHash}`);
  const verifierWasm = await contractWasmHash(server, SAK_TESTNET.ed25519Verifier);
  if (verifierWasm !== SAK_TESTNET.ed25519VerifierWasmHash) throw new Error(`verifier runs ${verifierWasm}`);
  const guardWasm = await contractWasmHash(server, target.channelGuard);
  log(`  wallet ${wallet}, wasm ${walletWasm} (canonical v0.8.0)`);

  const kit = createKit(kitOpts);
  attachWallet(kit, wallet, `ed25519:${hex(owner)}`);
  kit.externalSigners.addEd25519FromSecret(owner.secret());
  kit.externalSigners.addEd25519FromSecret(agent.secret());
  const ownerSel = selectedEd25519(Buffer.from(owner.rawPublicKey()));
  const agentSel = selectedEd25519(Buffer.from(agent.rawPublicKey()));
  const recoverCtx: RecoverContext = { kit, server, target, feePayer, wallet, log };

  log("\n3. Send 1 USDC to the wallet");
  const fund = await invokeAsSource(server, pass, feePayer, target.usdc, "transfer", [
    new Address(feePayer.publicKey()).toScVal(),
    new Address(wallet).toScVal(),
    nativeToScVal(WALLET_FUNDING, { type: "i128" }),
  ]);
  record("fee payer -> wallet: 1 USDC (SAC transfer)", fund.hash, fund.ledger);
  const balance = () => tokenBalance(server, target, wallet);
  const balanceFunded = await balance();
  log(`  wallet balance ${usdc(balanceFunded)} USDC`);

  // ---------------------------------------------------------------- leash
  log("\n4. Owner adds the 'agent' rule with kit.rules.add: one Ed25519 agent signer, channel-guard as its only policy");
  const params = guardParamsScVal(target, {
    providers: [provider.publicKey()],
    commitmentKeyHex: hex(voucher),
    dailyLimit: DAILY_LIMIT,
    maxRefundWait: MAX_REFUND_WAIT,
  });
  const addRule = await kit.rules.add(
    { tag: "Default", values: undefined },
    "agent",
    [ed25519ContractSigner(Buffer.from(agent.rawPublicKey()))],
    new Map([[target.channelGuard, params]]),
  );
  const added = await sakSubmit(kit, server, addRule, ownerSel, OWNER_RULE, true);
  const rule = scValToNative(added.returnValue ?? xdr.ScVal.scvVoid()) as { id: number };
  const agentRule = Number(rule.id);
  save({ agentRule });
  record(`owner: add_context_rule 'agent' (rule ${agentRule}) with channel-guard`, added.hash, added.ledger);
  const installed = (await readContract(server, pass, target.channelGuard, "params", xdr.ScVal.scvU32(agentRule), new Address(wallet).toScVal())) as {
    daily_limit: bigint;
    providers: string[];
  };
  log(`  guard params stored: daily_limit ${usdc(BigInt(installed.daily_limit))} USDC, providers ${installed.providers.join(", ")}`);

  // ---------------------------------------------------------------- agent pays
  log("\n5. Agent (rule only, signed by SAK) opens a 0.1 USDC channel to the approved provider");
  const open = await buildCall(target, feePayer, target.factory, "open", [
    xdr.ScVal.scvBytes(randomBytes(32)),
    new Address(target.usdc).toScVal(),
    new Address(wallet).toScVal(),
    xdr.ScVal.scvBytes(voucher.rawPublicKey()),
    new Address(provider.publicKey()).toScVal(),
    nativeToScVal(CHANNEL_DEPOSIT, { type: "i128" }),
    xdr.ScVal.scvU32(REFUND_WAIT),
  ]);
  const opened = await sakSubmit(kit, server, open, agentSel, agentRule, false);
  const channel = String(scValToNative(opened.returnValue ?? xdr.ScVal.scvVoid()));
  save({ channel, channelRecovered: false });
  record(`agent: factory.open -> channel ${channel} (0.1 USDC, refund wait ${REFUND_WAIT})`, opened.hash, opened.ledger);
  if (flags.leaveOpen) {
    log(`\n--leave-open: stopping with 0.1 USDC in ${channel}. Recover it with:\n  pnpm run recover -- ${relative(PACKAGE_DIR, runFile)} [--sweep]`);
    writeResult(target, flags, startedAt, false, { note: "Incomplete run (--leave-open).", wallet, channel, transactions: txs });
    return;
  }

  // From here on the channel holds money: whatever happens in steps 5-6, step 7 runs.
  let checksError: unknown;
  let channelWasm = "";
  let channelProvider = "";
  let spentToday = 0n;
  let balanceAfterOpen = 0n;
  const simulated: Verdict[] = [];
  let merchantPaid = 0n;
  let merchantPayment: { to: string; amount: string; hash: string; merchantBalance: string; spentTodayAfter: string } | undefined;
  try {
    channelWasm = await contractWasmHash(server, channel);
    channelProvider = String(await readContract(server, pass, target.channelGuard, "channel_provider", new Address(wallet).toScVal(), new Address(channel).toScVal()));
    spentToday = BigInt((await readContract(server, pass, target.channelGuard, "spent_today", xdr.ScVal.scvU32(agentRule), new Address(wallet).toScVal())) as bigint);
    balanceAfterOpen = await balance();
    log(`  guard: channel_provider = ${channelProvider}, spent_today = ${usdc(spentToday)} USDC; wallet ${usdc(balanceAfterOpen)} USDC`);
    if (channelProvider !== provider.publicKey()) throw new Error("the guard did not register the channel under the provider");
    if (spentToday !== CHANNEL_DEPOSIT) throw new Error(`spent_today is ${spentToday}, expected ${CHANNEL_DEPOSIT}`);

    // -------------------------------------------------------------- direct payment (v6)
    if (merchant) {
      const amount = target.maxPayment < DIRECT_AMOUNT ? target.maxPayment : DIRECT_AMOUNT;
      if (expectedDirectTransferCode(target, merchant.publicKey(), amount) !== null) {
        throw new Error(`a payment of ${amount} to the merchant would be refused by this target; nothing to send`);
      }
      log(`\n5b. Agent pays the approved merchant directly: usdc.transfer(wallet -> merchant, ${usdc(amount)} USDC), max_payment ${usdc(target.maxPayment)}`);
      const pay = await buildCall(target, feePayer, target.usdc, "transfer", [
        new Address(wallet).toScVal(),
        new Address(merchant.publicKey()).toScVal(),
        nativeToScVal(amount, { type: "i128" }),
      ]);
      const paid = await sakSubmit(kit, server, pay, agentSel, agentRule, false);
      record(`agent: usdc.transfer(wallet -> merchant, ${usdc(amount)} USDC), a direct payment within max_payment`, paid.hash, paid.ledger);
      const merchantBalance = await tokenBalance(server, target, merchant.publicKey());
      spentToday = BigInt((await readContract(server, pass, target.channelGuard, "spent_today", xdr.ScVal.scvU32(agentRule), new Address(wallet).toScVal())) as bigint);
      log(`  merchant holds ${usdc(merchantBalance)} USDC; guard spent_today = ${usdc(spentToday)} USDC`);
      if (merchantBalance !== amount) throw new Error(`the merchant holds ${merchantBalance}, expected ${amount}`);
      if (spentToday !== CHANNEL_DEPOSIT + amount) throw new Error(`spent_today is ${spentToday}, expected ${CHANNEL_DEPOSIT + amount}`);
      merchantPaid = amount;
      merchantPayment = { to: merchant.publicKey(), amount: amount.toString(), hash: paid.hash, merchantBalance: merchantBalance.toString(), spentTodayAfter: spentToday.toString() };
    }

    // -------------------------------------------------------------- refusals
    log("\n6. Simulate what the agent must not do (nothing is sent)");
    const sim = (contractId: string, method: string, args: xdr.ScVal[], call: string, expected: number | null) =>
      simulateAsAgent(server, target, feePayer, agent, agentRule, wallet, contractId, method, args, call, expected);
    const transferArgs = (to: string, amount: bigint) => [new Address(wallet).toScVal(), new Address(to).toScVal(), nativeToScVal(amount, { type: "i128" })];
    simulated.push(
      await sim(
        target.usdc,
        "transfer",
        transferArgs(provider.publicKey(), DIRECT_AMOUNT),
        "usdc.transfer(wallet -> approved provider, 0.01 USDC)",
        expectedDirectTransferCode(target, provider.publicKey(), DIRECT_AMOUNT),
      ),
    );
    simulated.push(
      await sim(
        target.usdc,
        "transfer",
        transferArgs(stranger, DIRECT_AMOUNT),
        "usdc.transfer(wallet -> a stranger G account, 0.01 USDC)",
        expectedDirectTransferCode(target, stranger, DIRECT_AMOUNT),
      ),
    );
    simulated.push(
      await sim(target.factory, "open", [
        xdr.ScVal.scvBytes(randomBytes(32)),
        new Address(target.usdc).toScVal(),
        new Address(wallet).toScVal(),
        xdr.ScVal.scvBytes(voucher.rawPublicKey()),
        new Address(stranger).toScVal(),
        nativeToScVal(CHANNEL_DEPOSIT, { type: "i128" }),
        xdr.ScVal.scvU32(REFUND_WAIT),
      ], "factory.open(to = a stranger G account, 0.1 USDC)", 4104),
    );
    const overLimit = merchantOverLimitCheck(target);
    if (overLimit) {
      simulated.push(await sim(target.usdc, "transfer", transferArgs(overLimit.to, overLimit.amount), `usdc.transfer(wallet -> merchant, max_payment + 1 = ${overLimit.amount})`, overLimit.code));
    }
    for (const v of simulated) {
      const got = v.refused ? `refused, channel-guard #${v.guardCode} ${v.guardError ?? ""}` : "allowed";
      log(`  ${v.call}: ${got} (expected ${v.expectedCode === null ? "allowed" : `#${v.expectedCode}`})`);
    }
  } catch (e) {
    checksError = e;
    log(`\n  a check failed (${(e as Error).message}); recovering the channel before stopping`);
  }

  // ---------------------------------------------------------------- recover
  log("\n7. Agent takes the money back: close_start, wait, refund");
  const recovered = await recoverChannel(recoverCtx, channel, agentSel, agentRule);
  if (recovered.closeStart) record("agent: channel.close_start", recovered.closeStart.hash, recovered.closeStart.ledger, true);
  if (recovered.refund) record("agent: channel.refund (0.1 USDC back to the wallet)", recovered.refund.hash, recovered.refund.ledger, true);
  save({ channelRecovered: true });
  const balanceFinal = await balance();
  log(`  wallet balance ${usdc(balanceFinal)} USDC`);
  if (checksError) throw checksError;
  if (!recovered.refund) throw new Error("the channel was not refunded");
  if (balanceFinal !== balanceFunded - merchantPaid) throw new Error(`wallet holds ${balanceFinal}, expected ${balanceFunded - merchantPaid}`);

  // ---------------------------------------------------------------- evidence
  log("\n8. Check every transaction on Horizon");
  for (const t of txs) {
    t.horizonSuccessful = await horizonSuccessful(t.hash);
    log(`  ${t.horizonSuccessful ? "ok " : "BAD"} ${t.hash}`);
  }
  const allOk = txs.every((t) => t.horizonSuccessful) && simulated.every((v) => v.ok);

  writeResult(target, flags, startedAt, allOk, {
    note: "Stellar TESTNET data from one run of interop/sak/demo.ts. Every key was created fresh for the run.",
    generatedAt: new Date().toISOString(),
    startedAt,
    network: "testnet",
    rpcUrl: target.rpcUrl,
    sdk: { "smart-account-kit": "0.11.1", "smart-account-kit-bindings": "0.6.0", "@stellar/stellar-sdk": "17.4.0" },
    target: { file: relative(PACKAGE_DIR, target.file), paramsVersion: target.paramsVersion, channelGuard: target.channelGuard, factory: target.factory, usdc: target.usdc, ...(target.paramsVersion === 6 ? { freshMerchant: target.freshMerchant } : {}) },
    wallet: {
      address: wallet,
      link: explorerContract(wallet),
      wasmHash: walletWasm,
      canonicalWasmHash: SAK_TESTNET.accountWasmHash,
      canonicalSource: "smart-account-kit docs/deployments-stellar-accounts-0.8-2026-10-25.md",
      ed25519Verifier: SAK_TESTNET.ed25519Verifier,
      ed25519VerifierWasmHash: verifierWasm,
      ownerRule: { id: OWNER_RULE, signer: `External(${SAK_TESTNET.ed25519Verifier}, ${hex(owner)})`, policies: [] },
      agentRule: { id: agentRule, name: "agent", context: "Default", signer: `External(${SAK_TESTNET.ed25519Verifier}, ${hex(agent)})`, policies: [target.channelGuard] },
    },
    channelGuardWasmHash: guardWasm,
    guardParams: {
      factory: target.factory,
      token: target.usdc,
      providers: [provider.publicKey()],
      commitment_key: hex(voucher),
      daily_limit: DAILY_LIMIT.toString(),
      max_refund_wait: MAX_REFUND_WAIT,
      ...(target.paramsVersion === 6 ? { merchants: target.merchants, max_payment: target.maxPayment.toString() } : {}),
    },
    accounts: { feePayer: feePayer.publicKey(), provider: provider.publicKey(), stranger, ...(merchant ? { merchant: merchant.publicKey() } : {}) },
    channel: { address: channel, wasmHash: channelWasm, deposit: CHANNEL_DEPOSIT.toString(), refundWait: REFUND_WAIT },
    reads: { channelProvider, spentToday: spentToday.toString() },
    balances: { funded: balanceFunded.toString(), afterOpen: balanceAfterOpen.toString(), final: balanceFinal.toString() },
    ...(merchantPayment ? { merchantPayment } : {}),
    simulated,
    signing: "Owner and agent signatures were made by Smart Account Kit: kit.multiSigners.adminOperation / operation with kit.externalSigners.addEd25519FromSecret for transactions, signAuthEntryWithSigners for the simulations. Rule IDs were chosen explicitly (owner 0, agent rule for every auth context).",
    transactions: txs,
    allChecksPassed: allOk,
  });
  if (merchant) log(`\nThe wallet still holds its USDC, and the merchant its payment. To sell it all back to XLM: pnpm run recover -- ${relative(PACKAGE_DIR, runFile)} --sweep`);
  if (!allOk) process.exitCode = 1;
}

/** Writes the public result where resultFile says (data/ unless the run passed). */
function writeResult(target: GuardTarget, flags: ReturnType<typeof runFlags>, startedAt: string, passed: boolean, result: object): void {
  const out = resultFile(target, flags, passed, startedAt);
  writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  log(`\nwrote ${relative(PACKAGE_DIR, out)}; all checks ${passed ? "passed" : "FAILED or incomplete"}`);
}

/**
 * The agent signs `contract.method(args)` under its rule with SAK's
 * signAuthEntryWithSigners, and the call is only simulated with that signature.
 */
async function simulateAsAgent(
  server: rpc.Server,
  target: GuardTarget,
  source: Keypair,
  agent: Keypair,
  agentRule: number,
  wallet: string,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  call: string,
  expectedCode: number | null,
): Promise<Verdict> {
  const pass = target.networkPassphrase;
  const build = async (auth: xdr.SorobanAuthorizationEntry[]) =>
    new TransactionBuilder(await server.getAccount(source.publicKey()), { fee: "1000000", networkPassphrase: pass })
      .addOperation(Operation.invokeContractFunction({ contract: contractId, function: method, args, auth }))
      .setTimeout(60)
      .build();
  const recording = await server.simulateTransaction(await build([]));
  if (rpc.Api.isSimulationError(recording)) throw new Error(`${call}: recording simulation failed: ${recording.error}`);
  const { sequence } = await server.getLatestLedger();
  const signed = await Promise.all(
    (recording.result?.auth ?? []).map((entry) => {
      return entryAddress(entry) === wallet ? signEntryAsRule(entry, agent, agentRule, pass, sequence + 60) : entry;
    }),
  );
  const sim = await server.simulateTransaction(await build(signed));
  const refused = rpc.Api.isSimulationError(sim);
  return verdict(call, target.channelGuard, refused, refused ? contractErrors(sim.events) : [], expectedCode);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? (e.stack ?? e.message) : e);
  process.exitCode = 1;
});
