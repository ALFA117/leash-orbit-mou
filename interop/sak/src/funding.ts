/**
 * Testnet money for fresh accounts: friendbot XLM, a USDC trustline, and
 * testnet USDC bought on the testnet DEX with a strict-send path payment.
 */
import { Asset, Horizon, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { HORIZON_TESTNET, sleep } from "./chain.ts";

/** Circle's testnet USDC issuer. Its SAC address is checked against the target before use. */
export const USDC_ISSUER_TESTNET = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

export function usdcAsset(): Asset {
  return new Asset("USDC", USDC_ISSUER_TESTNET);
}

export async function friendbot(address: string): Promise<void> {
  for (let i = 0; i < 3; i++) {
    const res = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(address)}`);
    if (res.ok) return;
    await sleep(3000);
  }
  throw new Error(`friendbot could not fund ${address}`);
}

export interface ClassicResult {
  hash: string;
  /** USDC received by the swap, base units (only for buyUsdc). */
  received?: bigint;
}

async function submit(horizon: Horizon.Server, kp: Keypair, passphrase: string, ops: ReturnType<typeof Operation.changeTrust>[]): Promise<string> {
  const account = await horizon.loadAccount(kp.publicKey());
  const b = new TransactionBuilder(account, { fee: "10000", networkPassphrase: passphrase }).setTimeout(120);
  for (const op of ops) b.addOperation(op);
  const tx = b.build();
  tx.sign(kp);
  const res = await horizon.submitTransaction(tx);
  return res.hash;
}

export async function addUsdcTrustline(kp: Keypair, passphrase: string, horizonUrl = HORIZON_TESTNET): Promise<ClassicResult> {
  const horizon = new Horizon.Server(horizonUrl);
  return { hash: await submit(horizon, kp, passphrase, [Operation.changeTrust({ asset: usdcAsset() })]) };
}

/**
 * Trustline plus a strict-send path payment of `sendXlm` XLM into USDC, in one
 * transaction. The quote comes from Horizon's path finder; at most 5 % slippage.
 */
export async function trustlineAndBuyUsdc(kp: Keypair, passphrase: string, sendXlm: string, minUsdcUnits: bigint, horizonUrl = HORIZON_TESTNET): Promise<ClassicResult> {
  const horizon = new Horizon.Server(horizonUrl);
  const paths = await horizon.strictSendPaths(Asset.native(), sendXlm, [usdcAsset()]).call();
  const best = paths.records
    .filter((r) => r.destination_asset_code === "USDC" && r.destination_asset_issuer === USDC_ISSUER_TESTNET)
    .sort((a, b) => Number(b.destination_amount) - Number(a.destination_amount))[0];
  if (!best) throw new Error(`no XLM -> USDC path on the testnet DEX for ${sendXlm} XLM`);
  const quoted = toUnits(best.destination_amount);
  if (quoted < minUsdcUnits) throw new Error(`the DEX quotes only ${best.destination_amount} USDC for ${sendXlm} XLM`);
  const destMin = (quoted * 95n) / 100n;
  const path = best.path.map((p) => (p.asset_type === "native" ? Asset.native() : new Asset(p.asset_code ?? "", p.asset_issuer ?? "")));
  const before = await usdcBalance(horizon, kp.publicKey());
  const hash = await submit(horizon, kp, passphrase, [
    Operation.changeTrust({ asset: usdcAsset() }),
    Operation.pathPaymentStrictSend({
      sendAsset: Asset.native(),
      sendAmount: sendXlm,
      destination: kp.publicKey(),
      destAsset: usdcAsset(),
      destMin: fromUnits(destMin),
      path,
    }),
  ]);
  const after = await usdcBalance(horizon, kp.publicKey());
  return { hash, received: after - before };
}

async function usdcBalance(horizon: Horizon.Server, address: string): Promise<bigint> {
  const acc = await horizon.loadAccount(address);
  const line = acc.balances.find(
    (b) => "asset_code" in b && b.asset_code === "USDC" && "asset_issuer" in b && b.asset_issuer === USDC_ISSUER_TESTNET,
  );
  return line ? toUnits(line.balance) : 0n;
}

/** "12.3456789" -> 123456789n (7 decimals). */
export function toUnits(amount: string): bigint {
  const [whole = "0", frac = ""] = amount.split(".");
  return BigInt(whole) * 10_000_000n + BigInt((frac + "0000000").slice(0, 7));
}

export function fromUnits(units: bigint): string {
  return `${units / 10_000_000n}.${(units % 10_000_000n).toString().padStart(7, "0")}`;
}
