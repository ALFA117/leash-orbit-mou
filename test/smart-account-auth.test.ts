/**
 * Golden vector for Pepe's smart-account signature, from a real v5 `open` that testnet
 * accepted (test/fixtures/v5-open-auth.json, fetched from Horizon; no network at test time).
 * Our code must compute the digest the agent key signed, and build the same credential.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Address, Keypair, StrKey, authorizeEntry, xdr } from "@stellar/stellar-sdk";
import { ROOT } from "../src/lib/config.ts";
import { contextRuleIds, smartAccountDigest, smartAccountSigner } from "../src/lib/soroban.ts";

interface Fixture {
  txHash: string;
  networkPassphrase: string;
  account: string;
  agentRuleId: number;
  agentPublicKey: string;
  ed25519Verifier: string;
  nonce: string;
  signatureExpirationLedger: number;
  invocationXdr: string;
  contextRuleIds: number[];
  signatureHex: string;
  entryXdr: string;
}

const fx = JSON.parse(readFileSync(join(ROOT, "test/fixtures/v5-open-auth.json"), "utf8")) as Fixture;
const recorded = xdr.SorobanAuthorizationEntry.fromXdr(fx.entryXdr, "base64");
const signature = Buffer.from(fx.signatureHex, "hex");
const agentKey = (hex: string) => Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(Buffer.from(hex, "hex")));

/** The entry as the simulation returned it: same call tree and nonce, no signature yet. */
function unsigned(): xdr.SorobanAuthorizationEntry {
  const c = recorded.credentials;
  assert.equal(c.type, "sorobanCredentialsAddressV2");
  const a = c.addressV2;
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({ address: a.address, nonce: a.nonce, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() }),
    ),
    rootInvocation: recorded.rootInvocation,
  });
}

/** The Soroban authorization payload of the entry, as the SDK computes it for signing. */
async function payloadOf(entry: xdr.SorobanAuthorizationEntry): Promise<Uint8Array> {
  let payload: Uint8Array | undefined;
  await authorizeEntry(
    entry,
    async (_preimage: xdr.HashIdPreimage, p: Uint8Array) => {
      payload = p;
      return { signatureScVal: xdr.ScVal.scvVoid() };
    },
    fx.signatureExpirationLedger,
    fx.networkPassphrase,
  );
  assert.ok(payload);
  return payload;
}

test("the fixture is the entry testnet accepted", () => {
  const a = recorded.credentials.type === "sorobanCredentialsAddressV2" ? recorded.credentials.addressV2 : undefined;
  assert.ok(a);
  assert.equal(Address.fromScAddress(a.address).toString(), fx.account);
  assert.equal(a.nonce.toString(), fx.nonce);
  assert.equal(a.signatureExpirationLedger, fx.signatureExpirationLedger);
  assert.equal(recorded.rootInvocation.toXdr("base64"), fx.invocationXdr);
});

test("our context rule ids match the recorded ones: one per context, all the agent rule", () => {
  assert.deepEqual(contextRuleIds(recorded.rootInvocation, fx.agentRuleId), fx.contextRuleIds);
});

test("the recorded agent signature verifies over the digest our code computes", async () => {
  const digest = smartAccountDigest(fx.account, contextRuleIds(recorded.rootInvocation, fx.agentRuleId), await payloadOf(unsigned()));
  assert.equal(agentKey(fx.agentPublicKey).verify(Buffer.from(digest), signature), true);
  // A different nonce gives a different payload, which the signature does not cover.
  const other = xdr.SorobanAuthorizationEntry.fromXdr(unsigned().toXdr());
  const a = other.credentials.type === "sorobanCredentialsAddressV2" ? other.credentials.addressV2 : undefined;
  assert.ok(a);
  const moved = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({ address: a.address, nonce: a.nonce + 1n, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() }),
    ),
    rootInvocation: other.rootInvocation,
  });
  const wrong = smartAccountDigest(fx.account, fx.contextRuleIds, await payloadOf(moved));
  assert.equal(agentKey(fx.agentPublicKey).verify(Buffer.from(wrong), signature), false);
});

// The fixture is a v5 `open`, so it is checked against the v5 deployment record. deployments/testnet.json
// now names the v6 account; the v5 record was kept as deployments/testnet.v5.json when v6 was deployed.
test("the agent key that signed it is the one in deployments/testnet.v5.json (the v5 deployment)", () => {
  const dep = JSON.parse(readFileSync(join(ROOT, "deployments/testnet.v5.json"), "utf8")) as { pepeAccount: string; agentPublicKey: string; ed25519Verifier: string };
  assert.equal(dep.pepeAccount, fx.account);
  assert.equal(dep.agentPublicKey, fx.agentPublicKey);
  assert.equal(dep.ed25519Verifier, fx.ed25519Verifier);
});

test("smartAccountSigner builds the credential byte for byte, apart from the signature itself", async () => {
  // A stand-in key signs in place of the agent's secret, which is not in the repo.
  const standIn = Keypair.random();
  const auth = {
    account: fx.account,
    ruleId: fx.agentRuleId,
    signer: { secretHex: Buffer.from(standIn.rawSecretKey()).toString("hex"), publicHex: fx.agentPublicKey, verifier: fx.ed25519Verifier },
  };
  const entry = unsigned();
  const signed = await authorizeEntry(entry, smartAccountSigner(entry, auth), fx.signatureExpirationLedger, fx.networkPassphrase);
  const ours = Buffer.from(signed.toXdr());
  const standInSig = standIn.sign(Buffer.from(smartAccountDigest(fx.account, fx.contextRuleIds, await payloadOf(unsigned()))));
  const at = ours.indexOf(standInSig);
  assert.ok(at > 0, "the stand-in signature is in the entry");
  signature.copy(ours, at);
  assert.equal(ours.toString("base64"), fx.entryXdr);
});
