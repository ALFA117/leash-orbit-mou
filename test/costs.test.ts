import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUTH_VALID_LEDGERS,
  accountLabel,
  breakEven,
  classify,
  cursorLedger,
  describeCall,
  entryChanges,
  feeSharePercent,
  feeSplit,
  feeUsd,
  hashesInJson,
  hashesInMarkdown,
  isPriced,
  pickChannels,
  recordedBreakEven,
  scanFinished,
  table,
  tokensForFeeShare,
  voucherAmount,
  xlm,
  type Call,
  type ChannelPick,
  type RecordedFee,
} from "../scripts/costs-lib.ts";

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

test("signatures sent to the RPC for a simulation expire within a few ledgers", () => {
  assert.ok(AUTH_VALID_LEDGERS >= 1 && AUTH_VALID_LEDGERS <= 2);
});

test("accountLabel names each deployment file's smart account", () => {
  assert.equal(accountLabel("testnet.json"), "v6");
  assert.equal(accountLabel("testnet.v5.json"), "v5");
  assert.equal(accountLabel("testnet.v1.json"), "v1");
  assert.equal(accountLabel("public-pepe.json"), "public v6");
  assert.equal(accountLabel("public-pepe.v4.json"), "public v4");
  assert.equal(accountLabel("testnet.json", "v7"), "v7");
  assert.equal(accountLabel("mainnet.json"), undefined);
  assert.equal(accountLabel("testnet.v5.json.bak"), undefined);
  assert.equal(accountLabel("notes.md"), undefined);
});

test("isPriced counts transfers from the smart account as merchant payments only on the current version", () => {
  assert.equal(isPriced("merchant_payment", "v6"), true);
  assert.equal(isPriced("merchant_payment", "public v6"), true);
  assert.equal(isPriced("merchant_payment", "v5"), false);
  assert.equal(isPriced("merchant_payment", "public v4"), false);
  assert.equal(isPriced("merchant_payment", "SAK wallet, v5 guard"), false);
  assert.equal(isPriced("open", "v4"), true);
  assert.equal(isPriced("g_to_g_transfer", "G account"), true);
  assert.equal(isPriced(undefined, "v6"), false);
});

test("the getEvents scan stops only when the page is short and the cursor reached the latest ledger", () => {
  const at = (ledger: number, n = 0) => `${(BigInt(ledger) << 32n) + BigInt(n)}-${n}`;
  assert.equal(cursorLedger(at(6_394_867, 5)), 6_394_867);
  assert.equal(cursorLedger(""), 0);
  // An empty page from the middle of the window: keep going.
  assert.equal(scanFinished({ events: [], cursor: at(6_300_000), latestLedger: 6_394_867 }, 200), false);
  // A full page at the end: keep going, there may be more.
  assert.equal(scanFinished({ events: new Array(200).fill(0), cursor: at(6_394_867), latestLedger: 6_394_867 }, 200), false);
  assert.equal(scanFinished({ events: [1], cursor: at(6_394_867), latestLedger: 6_394_867 }, 200), true);
});

test("voucherAmount cashes one step more than withdrawn, capped at the deposit", () => {
  assert.equal(voucherAmount(0n, 500_000n, 10_000n), 10_000n);
  assert.equal(voucherAmount(495_000n, 500_000n, 10_000n), 500_000n);
  assert.equal(voucherAmount(500_000n, 500_000n, 10_000n), 500_000n);
});

test("pickChannels finds the newest open channel and the newest one past its wait", () => {
  const base: ChannelPick = { channel: "C0", from: C1, to: G1, commitmentKey: "k", balance: 1n };
  const states: ChannelPick[] = [
    { ...base, channel: "old-open" },
    { ...base, channel: "past-wait", closeEffectiveAt: 100 },
    { ...base, channel: "waiting", closeEffectiveAt: 200 },
    { ...base, channel: "empty-past-wait", closeEffectiveAt: 50, balance: 0n },
    { ...base, channel: "other-provider", to: G2 },
    { ...base, channel: "other-key", commitmentKey: "x" },
    { ...base, channel: "other-owner", from: "CXYZ" },
    { ...base, channel: "new-open" },
  ];
  const o = { from: C1, commitmentKey: "k", providers: [G1], ledger: 150 };
  const got = pickChannels(states, o);
  assert.equal(got.open?.channel, "new-open");
  assert.equal(got.refundable?.channel, "past-wait");
  assert.equal(pickChannels(states, { ...o, ledger: 250 }).refundable?.channel, "waiting");
  assert.deepEqual(pickChannels([], o), { open: undefined, refundable: undefined });
});

test("recordedBreakEven picks the close to add and the latest G-to-G payment", () => {
  const row = (hash: string, step: RecordedFee["step"], fee: bigint, contract = "C", successful = true): RecordedFee => ({
    hash,
    step,
    account: "v6",
    createdAt: `2026-12-2${hash.length}T00:00:00Z`,
    successful,
    feeCharged: fee,
    contract,
  });
  const rows = [
    row("o1", "open", 364_122n),
    row("c-old", "provider_close", 47_853n, "Cold"),
    row("c-mpp", "provider_close", 87_312n, "Cmpp"),
    row("p1", "g_to_g_transfer", 12_000n),
    row("p2", "g_to_g_transfer", 11_888n),
    row("p3", "g_to_g_transfer", 1n, "C", false),
  ];
  // No close on the current guard: the simulated close of the current version is used.
  const sim = recordedBreakEven(rows, { currentChannels: new Set(["Cv6"]), simulatedClose: 30_894n });
  assert.equal(sim.payment?.hash, "p2");
  assert.deepEqual(sim.close, { fee: 30_894n, basis: "simulated close of the current version" });
  assert.equal(sim.opens[0]?.n, breakEven(364_122n + 30_894n, 11_888n));
  // A recorded close on a channel of the current guard wins.
  const v6 = recordedBreakEven([...rows, row("c-v6", "provider_close", 29_000n, "Cv6")], { currentChannels: new Set(["Cv6"]), simulatedClose: 30_894n });
  assert.equal(v6.close?.hash, "c-v6");
  assert.equal(v6.close?.fee, 29_000n);
  // Neither: the median of the recorded closes, not the latest (most expensive) one.
  const med = recordedBreakEven(rows, { currentChannels: new Set() });
  assert.equal(med.close?.fee, 47_853n);
  assert.match(med.close?.basis ?? "", /median of 2/);
  // No payment recorded: no break-even.
  assert.equal(recordedBreakEven(rows.filter((r) => r.step !== "g_to_g_transfer"), { currentChannels: new Set() }).opens[0]?.n, undefined);
});

test("fixed cost per channel: tokens needed for a fee share, in exact integers", () => {
  // The recorded v6 run of 2026-12-24: open 353,023 + close 22,446 stroops, XLM at $0.117294.
  const fee = { feeStroops: 353_023n + 22_446n, xlmMicroUsd: 117_294n };
  assert.equal(feeUsd(fee), "0.004404");
  assert.equal(tokensForFeeShare({ ...fee, priceBaseUnits: 1_000n }, 1n), 4_405n);
  assert.equal(tokensForFeeShare({ ...fee, priceBaseUnits: 1_000n }, 5n), 881n);
  assert.equal(tokensForFeeShare({ ...fee, priceBaseUnits: 20n }, 1n), 220_202n);
  assert.equal(tokensForFeeShare({ ...fee, priceBaseUnits: 2n }, 1n), 2_202_014n);
  assert.equal(feeSharePercent({ ...fee, priceBaseUnits: 1_000n }, 308n), "14.30%");
  // A fully spent 0.5 USDC channel carries the same value at any price, so the same share.
  for (const price of [1_000n, 20n, 2n]) assert.equal(feeSharePercent({ ...fee, priceBaseUnits: price }, 5_000_000n / price), "0.88%");
  // The boundary is strict: one token fewer is at or above the share.
  const i = { feeStroops: 100_000n, xlmMicroUsd: 1_000_000n, priceBaseUnits: 10n }; // $0.01 fee, $0.000001 a token
  assert.equal(tokensForFeeShare(i, 1n), 1_000_001n, "1,000,000 tokens is exactly 1%, not under it");
  assert.throws(() => tokensForFeeShare({ ...i, priceBaseUnits: 0n }, 1n));
});
