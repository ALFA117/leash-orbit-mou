import { test } from "node:test";
import assert from "node:assert/strict";
import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import { SAK_TESTNET, createKit, ed25519ContractSigner, sameRuleForEveryContext, selectedEd25519 } from "../src/kit.ts";
import { countContexts } from "../src/chain.ts";

function inv(children: xdr.SorobanAuthorizedInvocation[] = []): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(SAK_TESTNET.ed25519Verifier).toScAddress(), functionName: "f", args: [] }),
    ),
    subInvocations: children,
  });
}

test("one rule ID per auth context, all the agent's rule", () => {
  const root = inv([inv([inv()]), inv()]);
  assert.equal(countContexts(root), 4);
  const entry = new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: root });
  assert.deepEqual(sameRuleForEveryContext(1)(entry), [1, 1, 1, 1]);
});

test("the Ed25519 signer is External(canonical verifier, public key)", () => {
  const kp = Keypair.random();
  const pk = Buffer.from(kp.rawPublicKey());
  const s = ed25519ContractSigner(pk) as unknown as { tag: string; values: [string, Buffer] };
  assert.equal(s.tag, "External");
  assert.equal(s.values[0], SAK_TESTNET.ed25519Verifier);
  assert.equal(Buffer.from(s.values[1]).toString("hex"), pk.toString("hex"));
  assert.equal(selectedEd25519(pk).ed25519PublicKey, pk.toString("hex"));
});

test("the kit is built with a dedicated fee payer, never SAK's shared deployer", () => {
  const feePayer = Keypair.random();
  const kit = createKit({ rpcUrl: "https://soroban-testnet.stellar.org", networkPassphrase: "Test SDF Network ; September 2015", feePayer });
  assert.equal(kit.deployerPublicKey, feePayer.publicKey());
  assert.deepEqual(kit.acceptedWasmHashes, [SAK_TESTNET.accountWasmHash]);
  assert.equal(kit.ed25519VerifierAddress, SAK_TESTNET.ed25519Verifier);
});
