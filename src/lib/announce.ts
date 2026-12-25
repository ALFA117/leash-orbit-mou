/**
 * What a provider says about itself in the headers of the WebSocket handshake: its address and its
 * prices, in USDC base units per token. Pepe reads them before it locks a deposit.
 *
 * It is a hint, not a promise: whoever answers at the URL can write anything. So it can only make
 * Pepe stop. It never chooses who is paid (that is PROVIDER_ADDRESS or the deployment file, inside
 * the owner's list on-chain), and never sets a price (that is "ready", checked against Pepe's caps).
 * A provider that sends no headers, or ones that do not parse, is treated as before they existed.
 */
import { StrKey } from "@stellar/stellar-sdk";

const ADDRESS = "x-leash-provider";
const PRICE = "x-leash-price";
const INPUT_PRICE = "x-leash-input-price";

export interface Announcement {
  address?: string;
  /** USDC base units per output token. */
  price?: bigint;
  /** USDC base units per input token. */
  inputPrice?: bigint;
}

/** The header lines a provider's server adds to its handshake. */
export function announceHeaders(p: { address: string; pricePerToken: bigint; inputPricePerToken: bigint }): string[] {
  return [`${ADDRESS}: ${p.address}`, `${PRICE}: ${p.pricePerToken}`, `${INPUT_PRICE}: ${p.inputPricePerToken}`];
}

/** Reads the headers. A missing or malformed one (sent twice, not a G... address, not digits) is left out. */
export function readAnnouncement(headers: Record<string, string | string[] | undefined>): Announcement {
  const amount = (v: unknown) => (typeof v === "string" && /^\d{1,39}$/.test(v) ? BigInt(v) : undefined);
  const address = headers[ADDRESS];
  return {
    address: typeof address === "string" && StrKey.isValidEd25519PublicKey(address) ? address : undefined,
    price: amount(headers[PRICE]),
    inputPrice: amount(headers[INPUT_PRICE]),
  };
}
