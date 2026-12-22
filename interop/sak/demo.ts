/**
 * channel-guard on a standard Smart Account Kit wallet, end to end on Stellar testnet.
 *
 *   pnpm run demo                                   # channel-guard v5 (targets/v5-testnet.json)
 *   pnpm run demo -- --target targets/my-v6.json    # another deployment
 *
 * Every key is fresh. Secrets go to data/ (gitignored); public results go to
 * result-testnet.json.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { randomBytes } from "node:crypto";
import {
  Address,
  Keypair,
  Operation,
  TransactionBuilder,
  contract,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import type { SelectedSigner, SmartAccountKit } from "smart-account-kit";
import { PACKAGE_DIR, targetFromArgs, type GuardTarget } from "./src/target.ts";
import { guardParamsScVal } from "./src/guard-params.ts";
import {
  contractErrors,
  contractWasmHash,
  explorerContract,
  explorerTx,
  horizonSuccessful,
  invokeAsSource,
  readContract,
  sleep,
  usdc,
  waitForTx,
} from "./src/chain.ts";
import { addUsdcTrustline, friendbot, trustlineAndBuyUsdc, usdcAsset, USDC_ISSUER_TESTNET } from "./src/funding.ts";
import {
  SAK_TESTNET,
  attachWallet,
  createKit,
  deployWallet,
  ed25519ContractSigner,
  sameRuleForEveryContext,
  selectedEd25519,
  signEntryAsRule,
} from "./src/kit.ts";

const OWNER_RULE = 0;
const WALLET_FUNDING = 10_000_000n; // 1 USDC
const CHANNEL_DEPOSIT = 1_000_000n; // 0.1 USDC
const DAILY_LIMIT = 10_000_000n; // 1 USDC
const MAX_REFUND_WAIT = 120;
const REFUND_WAIT = 12;
const GUARD_ERRORS: Record<number, string> = { 4104: "ProviderNotApproved", 4110: "UnexpectedTransfer" };

interface TxRecord {
  step: string;
  hash: string;
  link: string;
  ledger?: number;
  horizonSuccessful?: boolean;
}

interface Verdict {
  call: string;
  refused: boolean;
  expectedCode: number;
  codes: { contract: string; code: number }[];
  guardCode?: number;
  guardError?: string;
  ok: boolean;
}

const txs: TxRecord[] = [];
const log = (msg: string) => console.log(msg);

function record(step: string, hash: string, ledger?: number): void {
  txs.push({ step, hash, link: explorerTx(hash), ledger });
  log(`  tx ${hash}  (${step})`);
}

async function main(): Promise<void> {
  const target = targetFromArgs(process.argv.slice(2));
  const server = new rpc.Server(target.rpcUrl);
  const pass = target.networkPassphrase;
  const startedAt = new Date().toISOString();
  log(`channel-guard v${target.paramsVersion} ${target.channelGuard} on a Smart Account Kit wallet (Stellar testnet, ${startedAt})`);

  // The issuer we buy from must be the asset behind the target's USDC SAC.
  const sacFromIssuer = usdcAsset().contractId(pass);
  if (sacFromIssuer !== target.usdc) throw new Error(`USDC:${USDC_ISSUER_TESTNET} is ${sacFromIssuer}, not the target's ${target.usdc}`);

  // ---------------------------------------------------------------- fresh keys
  const feePayer = Keypair.random(); // sources transactions, pays fees, buys the USDC
  const provider = Keypair.random();
  const owner = Keypair.random();
  const agent = Keypair.random();
  const voucher = Keypair.random(); // signs the agent's vouchers; only its public key goes on chain
  const stranger = Keypair.random().publicKey();
  const dataDir = join(PACKAGE_DIR, "data");
  mkdirSync(dataDir, { recursive: true });
  const secretsFile = join(dataDir, `run-${startedAt.replace(/[:.]/g, "-")}.json`);
  writeFileSync(
    secretsFile,
    JSON.stringify(
      { note: "Testnet only. Gitignored.", feePayer: feePayer.secret(), provider: provider.secret(), owner: owner.secret(), agent: agent.secret(), voucher: voucher.secret() },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  log(`fresh keys saved to ${relative(PACKAGE_DIR, secretsFile)} (gitignored)`);
  const hex = (k: Keypair) => Buffer.from(k.rawPublicKey()).toString("hex");

  // ---------------------------------------------------------------- money
  log("\n1. Fund fresh testnet accounts");
  await Promise.all([friendbot(feePayer.publicKey()), friendbot(provider.publicKey())]);
  const buy = await trustlineAndBuyUsdc(feePayer, pass, "200", WALLET_FUNDING + 1_000_000n);
  record("fee payer: USDC trustline and strict-send path payment XLM -> USDC on the testnet DEX", buy.hash);
  log(`  bought ${usdc(buy.received ?? 0n)} USDC`);
  const providerLine = await addUsdcTrustline(provider, pass);
  record("provider: USDC trustline", providerLine.hash);

  // ---------------------------------------------------------------- wallet
  log("\n2. Create a canonical OpenZeppelin v0.8.0 smart account (Smart Account Kit bindings), owner = Ed25519 key");
  const kitOpts = { rpcUrl: target.rpcUrl, networkPassphrase: pass, feePayer };
  const deployed = await deployWallet(kitOpts, owner);
  const wallet = deployed.contractId;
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

  log("\n3. Send 1 USDC to the wallet");
  const fund = await invokeAsSource(server, pass, feePayer, target.usdc, "transfer", [
    new Address(feePayer.publicKey()).toScVal(),
    new Address(wallet).toScVal(),
    nativeToScVal(WALLET_FUNDING, { type: "i128" }),
  ]);
  record("fee payer -> wallet: 1 USDC (SAC transfer)", fund.hash, fund.ledger);
  const balance = async () => BigInt((await readContract(server, pass, target.usdc, "balance", new Address(wallet).toScVal())) as bigint);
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
  record(`owner: add_context_rule 'agent' (rule ${agentRule}) with channel-guard`, added.hash, added.ledger);
  const installed = (await readContract(server, pass, target.channelGuard, "params", xdr.ScVal.scvU32(agentRule), new Address(wallet).toScVal())) as {
    daily_limit: bigint;
    providers: string[];
  };
  log(`  guard params stored: daily_limit ${usdc(BigInt(installed.daily_limit))} USDC, providers ${installed.providers.join(", ")}`);

  // ---------------------------------------------------------------- agent pays
  log("\n5. Agent (rule only, signed by SAK) opens a 0.1 USDC channel to the approved provider");
  const salt = randomBytes(32);
  const open = await contract.AssembledTransaction.build({
    contractId: target.factory,
    method: "open",
    args: [
      xdr.ScVal.scvBytes(salt),
      new Address(target.usdc).toScVal(),
      new Address(wallet).toScVal(),
      xdr.ScVal.scvBytes(voucher.rawPublicKey()),
      new Address(provider.publicKey()).toScVal(),
      nativeToScVal(CHANNEL_DEPOSIT, { type: "i128" }),
      xdr.ScVal.scvU32(REFUND_WAIT),
    ],
    networkPassphrase: pass,
    rpcUrl: target.rpcUrl,
    publicKey: feePayer.publicKey(),
    parseResultXdr: (r: xdr.ScVal) => scValToNative(r),
    timeoutInSeconds: 60,
  });
  const opened = await sakSubmit(kit, server, open, agentSel, agentRule, false);
  const channel = String(scValToNative(opened.returnValue ?? xdr.ScVal.scvVoid()));
  record(`agent: factory.open -> channel ${channel} (0.1 USDC, refund wait ${REFUND_WAIT})`, opened.hash, opened.ledger);
  const channelWasm = await contractWasmHash(server, channel);

  const channelProvider = String(await readContract(server, pass, target.channelGuard, "channel_provider", new Address(wallet).toScVal(), new Address(channel).toScVal()));
  const spentToday = BigInt((await readContract(server, pass, target.channelGuard, "spent_today", xdr.ScVal.scvU32(agentRule), new Address(wallet).toScVal())) as bigint);
  const balanceAfterOpen = await balance();
  log(`  guard: channel_provider = ${channelProvider}, spent_today = ${usdc(spentToday)} USDC; wallet ${usdc(balanceAfterOpen)} USDC`);
  if (channelProvider !== provider.publicKey()) throw new Error("the guard did not register the channel under the provider");
  if (spentToday !== CHANNEL_DEPOSIT) throw new Error(`spent_today is ${spentToday}, expected ${CHANNEL_DEPOSIT}`);

  // ---------------------------------------------------------------- refusals
  log("\n6. Simulate what the agent must not do (nothing is sent)");
  const direct = await simulateAsAgent(server, target, feePayer, agent, agentRule, wallet, target.usdc, "transfer", [
    new Address(wallet).toScVal(),
    new Address(provider.publicKey()).toScVal(),
    nativeToScVal(100_000n, { type: "i128" }),
  ], "usdc.transfer(wallet -> approved provider, 0.01 USDC)", 4110);
  const strangerOpen = await simulateAsAgent(server, target, feePayer, agent, agentRule, wallet, target.factory, "open", [
    xdr.ScVal.scvBytes(randomBytes(32)),
    new Address(target.usdc).toScVal(),
    new Address(wallet).toScVal(),
    xdr.ScVal.scvBytes(voucher.rawPublicKey()),
    new Address(stranger).toScVal(),
    nativeToScVal(CHANNEL_DEPOSIT, { type: "i128" }),
    xdr.ScVal.scvU32(REFUND_WAIT),
  ], "factory.open(to = a stranger G account, 0.1 USDC)", 4104);
  for (const v of [direct, strangerOpen]) log(`  ${v.call}: ${v.refused ? `refused, channel-guard #${v.guardCode} ${v.guardError ?? ""}` : "NOT refused"}`);

  // ---------------------------------------------------------------- recover
  log("\n7. Agent takes the money back: close_start, wait, refund");
  const close = await contract.AssembledTransaction.build({
    contractId: channel,
    method: "close_start",
    args: [],
    networkPassphrase: pass,
    rpcUrl: target.rpcUrl,
    publicKey: feePayer.publicKey(),
    parseResultXdr: () => undefined,
    timeoutInSeconds: 60,
  });
  const closed = await sakSubmit(kit, server, close, agentSel, agentRule, false);
  record("agent: channel.close_start", closed.hash, closed.ledger);
  const refundAt = closed.ledger + REFUND_WAIT + 1;
  log(`  waiting for ledger ${refundAt}`);
  while ((await server.getLatestLedger()).sequence < refundAt) await sleep(2000);
  let refunded: Submitted | undefined;
  for (let attempt = 0; attempt < 5 && !refunded; attempt++) {
    try {
      const refund = await contract.AssembledTransaction.build({
        contractId: channel,
        method: "refund",
        args: [],
        networkPassphrase: pass,
        rpcUrl: target.rpcUrl,
        publicKey: feePayer.publicKey(),
        parseResultXdr: () => undefined,
        timeoutInSeconds: 60,
      });
      refunded = await sakSubmit(kit, server, refund, agentSel, agentRule, false);
    } catch (e) {
      if (attempt === 4) throw e;
      log(`  refund not ready yet (${(e as Error).message.slice(0, 80)}), retrying`);
      await sleep(6000);
    }
  }
  if (!refunded) throw new Error("refund failed");
  record("agent: channel.refund (0.1 USDC back to the wallet)", refunded.hash, refunded.ledger);
  const balanceFinal = await balance();
  log(`  wallet balance ${usdc(balanceFinal)} USDC`);
  if (balanceFinal !== balanceFunded) throw new Error(`wallet holds ${balanceFinal}, expected ${balanceFunded}`);

  // ---------------------------------------------------------------- evidence
  log("\n8. Check every transaction on Horizon");
  for (const t of txs) {
    t.horizonSuccessful = await horizonSuccessful(t.hash);
    log(`  ${t.horizonSuccessful ? "ok " : "BAD"} ${t.hash}`);
  }
  const allOk = txs.every((t) => t.horizonSuccessful) && direct.ok && strangerOpen.ok;

  const result = {
    note: "Stellar TESTNET data from one run of interop/sak/demo.ts. Every key was created fresh for the run.",
    generatedAt: new Date().toISOString(),
    startedAt,
    network: "testnet",
    rpcUrl: target.rpcUrl,
    sdk: { "smart-account-kit": "0.11.1", "smart-account-kit-bindings": "0.6.0", "@stellar/stellar-sdk": "17.4.0" },
    target: { file: relative(PACKAGE_DIR, target.file), paramsVersion: target.paramsVersion, channelGuard: target.channelGuard, factory: target.factory, usdc: target.usdc },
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
    accounts: { feePayer: feePayer.publicKey(), provider: provider.publicKey(), stranger },
    channel: { address: channel, wasmHash: channelWasm, deposit: CHANNEL_DEPOSIT.toString(), refundWait: REFUND_WAIT },
    reads: { channelProvider, spentToday: spentToday.toString() },
    balances: { funded: balanceFunded.toString(), afterOpen: balanceAfterOpen.toString(), final: balanceFinal.toString() },
    simulated: [direct, strangerOpen],
    signing: "Owner and agent signatures were made by Smart Account Kit: kit.multiSigners.adminOperation / operation with kit.externalSigners.addEd25519FromSecret for transactions, signAuthEntryWithSigners for the simulations. Rule IDs were chosen explicitly (owner 0, agent rule for every auth context).",
    transactions: txs,
    allChecksPassed: allOk,
  };
  const out = join(PACKAGE_DIR, "result-testnet.json");
  writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  log(`\nwrote ${relative(PACKAGE_DIR, out)}; all checks ${allOk ? "passed" : "FAILED"}`);
  if (!allOk) process.exitCode = 1;
}

interface Submitted {
  hash: string;
  ledger: number;
  returnValue?: xdr.ScVal;
}

/** Signs a built transaction with one SAK Ed25519 signer under one rule, submits it through SAK, waits for it. */
async function sakSubmit<T>(kit: SmartAccountKit, server: rpc.Server, tx: contract.AssembledTransaction<T>, signer: SelectedSigner, ruleId: number, admin: boolean): Promise<Submitted> {
  const opts = { resolveContextRuleIds: sameRuleForEveryContext(ruleId) };
  const res = admin ? await kit.multiSigners.adminOperation(tx, [signer], opts) : await kit.multiSigners.operation(tx, [signer], opts);
  if (!res.success && !res.hash) throw new Error(`Smart Account Kit: ${describe(res.error)}`);
  if (!res.hash) throw new Error("Smart Account Kit returned no hash");
  const got = await waitForTx(server, res.hash); // SAK polls ~10 s; wait longer if the network is slow
  return { hash: res.hash, ledger: got.ledger, returnValue: got.returnValue };
}

function describe(e: unknown): string {
  if (e instanceof Error) return e.message;
  return typeof e === "string" ? e : JSON.stringify(e);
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
  expectedCode: number,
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
      const c = entry.credentials;
      const who = c.type === "sorobanCredentialsAddress" ? Address.fromScAddress(c.address.address).toString() : undefined;
      return who === wallet ? signEntryAsRule(entry, agent, agentRule, pass, sequence + 60) : entry;
    }),
  );
  const sim = await server.simulateTransaction(await build(signed));
  const refused = rpc.Api.isSimulationError(sim);
  const codes = refused ? contractErrors(sim.events) : [];
  const guard = codes.find((c) => c.contract === target.channelGuard);
  return {
    call,
    refused,
    expectedCode,
    codes,
    guardCode: guard?.code,
    guardError: guard ? GUARD_ERRORS[guard.code] : undefined,
    ok: refused && guard?.code === expectedCode,
  };
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? (e.stack ?? e.message) : e);
  process.exitCode = 1;
});
