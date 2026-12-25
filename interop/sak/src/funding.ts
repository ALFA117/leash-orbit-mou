/**
 * Testnet money for fresh accounts: friendbot XLM, a USDC trustline, and
 * exactly the testnet USDC a run needs, bought on the testnet DEX with a
 * strict-receive path payment (and sold back by the recover script).
 */
import { Asset, Horizon, type Keypair, Operation, TransactionBuilder, type xdr } from "@stellar/stellar-sdk";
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

async function submit(horizon: Horizon.Server, kp: Keypair, passphrase: string, ops: xdr.Operation[]): Promise<string> {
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

/** `units` raised by `pct` percent, rounded up (slippage allowance). */
export function plusPercent(units: bigint, pct: bigint): bigint {
  return (units * (100n + pct) + 99n) / 100n;
}

/**
 * Trustline plus a strict-receive path payment that buys exactly `usdcUnits`
 * testnet USDC with XLM, in one transaction. The XLM side is quoted by
 * Horizon's path finder and capped at the quote plus 5 %, and never above
 * `maxXlm`. Buying only what the run needs keeps shared testnet liquidity in
 * the DEX instead of stranding it in a throwaway account.
 */
export async function trustlineAndBuyExactUsdc(kp: Keypair, passphrase: string, usdcUnits: bigint, maxXlm: string, horizonUrl = HORIZON_TESTNET): Promise<ClassicResult> {
  const horizon = new Horizon.Server(horizonUrl);
  const paths = await horizon.strictReceivePaths([Asset.native()], usdcAsset(), fromUnits(usdcUnits)).call();
  const best = paths.records.filter((r) => r.source_asset_type === "native").sort((a, b) => Number(toUnits(a.source_amount) - toUnits(b.source_amount)))[0];
  if (!best) throw new Error(`no XLM -> USDC path on the testnet DEX for ${fromUnits(usdcUnits)} USDC`);
  const sendMax = plusPercent(toUnits(best.source_amount), 5n);
  if (sendMax > toUnits(maxXlm)) throw new Error(`the DEX wants ${best.source_amount} XLM for ${fromUnits(usdcUnits)} USDC, over the ${maxXlm} XLM cap`);
  const path = best.path.map((p) => (p.asset_type === "native" ? Asset.native() : new Asset(p.asset_code ?? "", p.asset_issuer ?? "")));
  const before = await usdcBalance(horizon, kp.publicKey());
  const hash = await submit(horizon, kp, passphrase, [
    Operation.changeTrust({ asset: usdcAsset() }),
    Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(),
      sendMax: fromUnits(sendMax),
      destination: kp.publicKey(),
      destAsset: usdcAsset(),
      destAmount: fromUnits(usdcUnits),
      path,
    }),
  ]);
  const after = await usdcBalance(horizon, kp.publicKey());
  return { hash, received: after - before };
}

/**
 * Sells all of `kp`'s testnet USDC back to XLM on the DEX (strict send, at most
 * 5 % under the quote), so a finished run leaves no USDC in a throwaway account.
 * Returns undefined when there is nothing to sell.
 */
export async function sellAllUsdc(kp: Keypair, passphrase: string, horizonUrl = HORIZON_TESTNET): Promise<(ClassicResult & { sold: bigint }) | undefined> {
  const horizon = new Horizon.Server(horizonUrl);
  const units = await usdcBalance(horizon, kp.publicKey());
  if (units === 0n) return undefined;
  const paths = await horizon.strictSendPaths(usdcAsset(), fromUnits(units), [Asset.native()]).call();
  const best = paths.records.filter((r) => r.destination_asset_type === "native").sort((a, b) => Number(toUnits(b.destination_amount) - toUnits(a.destination_amount)))[0];
  if (!best) throw new Error(`no USDC -> XLM path on the testnet DEX for ${fromUnits(units)} USDC`);
  const destMin = (toUnits(best.destination_amount) * 95n) / 100n;
  const path = best.path.map((p) => (p.asset_type === "native" ? Asset.native() : new Asset(p.asset_code ?? "", p.asset_issuer ?? "")));
  const hash = await submit(horizon, kp, passphrase, [
    Operation.pathPaymentStrictSend({
      sendAsset: usdcAsset(),
      sendAmount: fromUnits(units),
      destination: kp.publicKey(),
      destAsset: Asset.native(),
      destMin: fromUnits(destMin > 0n ? destMin : 1n),
      path,
    }),
  ]);
  return { hash, sold: units };
}

export async function usdcBalance(horizon: Horizon.Server, address: string): Promise<bigint> {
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
