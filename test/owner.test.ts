/** The owner's emergency stop, against a fake Soroban client: what freeze and unfreeze ask channel-guard to do, and with whose key. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import type { Actors } from "../src/lib/actors.ts";
import type { SmartAccountAuth } from "../src/lib/soroban.ts";
import { freeze, isFrozen, unfreeze } from "../src/owner/freeze.ts";

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const GUARD = contract(1);
const PEPE = contract(2);

interface Call {
  contract: string;
  method: string;
  args: string[];
  auth?: SmartAccountAuth;
}

function actors(frozen: boolean) {
  const reads: Call[] = [];
  const invokes: Call[] = [];
  const xdrs = (args: xdr.ScVal[]) => args.map((a) => a.toXdr("base64"));
  const sb = {
    async read(contract: string, method: string, ...args: xdr.ScVal[]) {
      reads.push({ contract, method, args: xdrs(args) });
      return frozen;
    },
    async invoke(contract: string, method: string, args: xdr.ScVal[], auth?: SmartAccountAuth) {
      invokes.push({ contract, method, args: xdrs(args), auth });
      return { hash: "ab".repeat(32), ledger: 1, returnValue: undefined };
    },
  };
  const signer = (n: number) => ({ secretHex: String(n).repeat(64), publicHex: String(n + 1).repeat(64), verifier: contract(3) });
  const a = {
    dep: { channelGuard: GUARD, pepeAccount: PEPE, agentRuleId: 1, ownerRuleId: 0 },
    sb,
    owner: { account: PEPE, ruleId: 0, signer: signer(4) },
    agent: { account: PEPE, ruleId: 1, signer: signer(6) },
  } as unknown as Actors;
  return { a, reads, invokes };
}

/** set_frozen(on, agent rule id, Pepe's account), as channel-guard takes it. */
const setFrozenArgs = (on: boolean) => [xdr.ScVal.scvBool(on), xdr.ScVal.scvU32(1), new Address(PEPE).toScVal()].map((v) => v.toXdr("base64"));

test("isFrozen reads channel-guard's flag for the agent rule of Pepe's account", async () => {
  const { a, reads } = actors(true);
  assert.equal(await isFrozen(a), true);
  assert.deepEqual(reads, [{ contract: GUARD, method: "frozen", args: [xdr.ScVal.scvU32(1).toXdr("base64"), new Address(PEPE).toScVal().toXdr("base64")] }]);
});

test("freeze calls set_frozen(true, agentRuleId, pepeAccount) signed by the owner", async () => {
  const { a, invokes } = actors(false);
  const tx = await freeze(a);
  assert.equal(tx?.hash, "ab".repeat(32));
  assert.equal(invokes.length, 1);
  assert.equal(invokes[0]?.contract, GUARD);
  assert.equal(invokes[0]?.method, "set_frozen");
  assert.deepEqual(invokes[0]?.args, setFrozenArgs(true));
  assert.equal(invokes[0]?.auth, a.owner);
  assert.equal(invokes[0]?.auth?.ruleId, 0);
});

test("unfreeze calls set_frozen(false, agentRuleId, pepeAccount) signed by the owner", async () => {
  const { a, invokes } = actors(true);
  await unfreeze(a);
  assert.equal(invokes.length, 1);
  assert.equal(invokes[0]?.method, "set_frozen");
  assert.deepEqual(invokes[0]?.args, setFrozenArgs(false));
  assert.equal(invokes[0]?.auth, a.owner);
});

test("nothing is sent when the flag is already as asked", async () => {
  const frozen = actors(true);
  assert.equal(await freeze(frozen.a), undefined);
  assert.equal(frozen.invokes.length, 0);
  const open = actors(false);
  assert.equal(await unfreeze(open.a), undefined);
  assert.equal(open.invokes.length, 0);
});

test("unfreeze with Pepe's own key asks with the agent rule, so channel-guard can refuse it", async () => {
  const { a, invokes } = actors(true);
  await unfreeze(a, a.agent);
  assert.equal(invokes[0]?.auth, a.agent);
  assert.equal(invokes[0]?.auth?.ruleId, 1);
  assert.deepEqual(invokes[0]?.args, setFrozenArgs(false));
});
