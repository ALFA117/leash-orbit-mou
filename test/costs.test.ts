import { test } from "node:test";
import assert from "node:assert/strict";
import { breakEven, classify, describeCall, entryChanges, feeSplit, hashesInJson, hashesInMarkdown, table, xlm, type Call } from "../scripts/costs-lib.ts";

const H1 = "a".repeat(64);
const H2 = "b".repeat(64);
const G1 = "GAWNAL7LX2U7634H2FKPWSCCX2AKS3JCW44VN6MME2LZDZDXG54KF6HQ";
const G2 = "GBTO6E3JVAR3CW6ZAZJTHRILF66WTCNAM3ZUE34YYJIULRVQYZ2NBRRK";
const C1 = "CCPRJCZO64T7F3NMDBLZ4GNTCF7TS3PS4BZFFOD2KHIGEKF5RXOOITYU";

test("xlm prints stroops with 7 decimals", () => {
  assert.equal(xlm(2_867_579n), "0.2867579");
  assert.equal(xlm(10_000_000n), "1.0000000");
  assert.equal(xlm(100n), "0.0000100");
  assert.equal(xlm(-5n), "-0.0000005");
});

test("break-even rounds up and refuses a zero payment fee", () => {
  assert.equal(breakEven(2_954_891n, 11_888n), 249);
  assert.equal(breakEven(100n, 50n), 2);
  assert.equal(breakEven(101n, 50n), 3);
  assert.throws(() => breakEven(1n, 0n));
});

function envelope(fn: string, args: unknown[], bump = false, auth: string[] = []) {
  const tx = {
    tx: {
      fee: 5000,
      ext: { v1: { resource_fee: "19723" } },
      operations: [
        {
          body: {
            invoke_host_function: {
              host_function: { invoke_contract: { contract_address: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA", function_name: fn, args } },
              auth: auth.map((address) => ({ credentials: { address_v2: { address } } })),
            },
          },
        },
      ],
    },
  };
  return bump ? { tx_fee_bump: { tx: { inner_tx: { tx } } } } : { tx };
}

test("describeCall reads plain and fee-bumped envelopes", () => {
  const plain = describeCall(envelope("top_up", [{ i128: "100" }], false, [C1]))!;
  assert.equal(plain.fn, "top_up");
  assert.equal(plain.feeBump, false);
  assert.equal(plain.declaredResourceFee, 19723n);
  assert.deepEqual(plain.signers, [C1]);
  const bumped = describeCall(envelope("transfer", [{ address: G1 }, { address: G2 }, { i128: "100000" }], true, [G1]))!;
  assert.equal(bumped.feeBump, true);
  assert.equal(bumped.firstAddress, G1);
  assert.equal(bumped.secondAddress, G2);
  assert.equal(describeCall({ tx: { tx: { operations: [{ body: { payment: {} } }] } } }), undefined);
});

test("classify prices channel calls and payments to G accounts only", () => {
  const call = (fn: string, first?: string, second?: string): Call => ({ contract: "C", fn, firstAddress: first, secondAddress: second, signers: [], feeBump: false });
  assert.equal(classify(call("open")), "open");
  assert.equal(classify(call("close")), "provider_close");
  assert.equal(classify(call("settle")), "provider_settle");
  assert.equal(classify(call("close_start")), "close_start");
  assert.equal(classify(call("refund")), "refund");
  assert.equal(classify(call("transfer", C1, G2)), "merchant_payment");
  assert.equal(classify(call("transfer", G1, G2)), "g_to_g_transfer");
  // Funding a contract creates its balance entry: not a payment the sheet compares.
  assert.equal(classify(call("transfer", G1, C1)), undefined);
  assert.equal(classify(call("set_providers")), undefined);
});

test("feeSplit and entryChanges read soroban meta", () => {
  const meta = {
    v4: {
      soroban_meta: { ext: { v1: { total_non_refundable_resource_fee_charged: "22148", total_refundable_resource_fee_charged: "2845331", rent_fee_charged: "2842938" } } },
      operations: [
        {
          changes: [
            { created: { data: { contract_data: {} } } },
            { created: { data: { ttl: {} } } },
            { state: { data: { ttl: {} } } },
            { updated: { data: { ttl: {} } } },
            { updated: { data: { contract_data: {} } } },
          ],
        },
      ],
    },
  };
  assert.deepEqual(feeSplit(meta), { nonRefundable: 22148n, refundable: 2845331n, rent: 2842938n });
  assert.deepEqual(entryChanges(meta), { created: 1, renewed: 1 });
  assert.equal(feeSplit({ v2: {} }), undefined);
});

test("hashes are found only where a transaction hash belongs", () => {
  const doc = { a: { hash: H1, commitment_key: H2 }, b: [{ transaction: H1 }, { txHash: H2 }], wasmHash: H2 };
  assert.deepEqual(hashesInJson(doc).sort(), [H1, H2]);
  assert.deepEqual(hashesInJson({ wasmHash: H2 }), []);
  assert.deepEqual(hashesInMarkdown(`[x](https://stellar.expert/explorer/testnet/tx/${H1}) and /tx/${H1} and /contract/${H2}`), [H1]);
});

test("table pads columns", () => {
  assert.equal(table(["a", "bb"], [["ccc", "d"]]), "a    bb\n---  --\nccc  d");
});
