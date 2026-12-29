# History: the submission period and channel-guard v1 to v5

The current deployment is v6. Its contract IDs and key transactions are in the [README](../README.md#proof-on-v6). This page keeps what was built in the period, the older versions and their transactions. Every one is still on Stellar testnet, and `pnpm verify-live` checks every transaction and contract linked here. The voucher log of the v6 run and the check of its last voucher against the chain are in [evidence/v6-run](evidence/v6-run/README.md). The same check works on older cash-outs, for example the v4 cycle below: `pnpm verify-close 5fbdc112bc71492c884f902bfc186a93432c7d5a579cb29d2b2c5d22cfed77ef --open 510a6ec63c420659bcd729838eb69cc0e5194ac4db25cd451e04e4a918e3eb18`.

The [uncut demo video](https://leash-orbit-mou.vercel.app/demo-uncut-v5.mp4) was recorded on v5; the [2-minute video](https://leash-orbit-mou.vercel.app/demo.mp4) shows v6. Everything recorded on v1 to v5 below stays valid history: those contracts are still on testnet. The original plan, written in Spanish on 13 December before the period, is kept as a record in [PLAN.md](PLAN.md).

<a id="built-during-the-submission-period"></a>

## Before and during the submission period

The period opened on 14 December 2026, 10:00 (UTC-6). Git records when code was committed, not when it was written. Dates are Mexico City time.

**Before the period (13 December, 13 commits ending at [`3de1e6c`](https://github.com/ALFA117/leash-orbit-mou/commits/3de1e6c)).** channel-guard v1: address prediction, approved providers, the daily budget, money only into channels (errors #4102 and #4110) and a cap on the refund wait (#4108), with 16 contract tests, deployed on testnet at 22:42 ([`CDZX7PFI…`](https://stellar.expert/explorer/testnet/contract/CDZX7PFIEDTRNWACWXERMRVTQEMANHM2MBCTTIIV4DCL5PWIROVJBZXD)). The TypeScript client; the provider and Pepe paying per token with vouchers and the 32-token credit window (the provider then called a paid model API); 8 attacks; the demo page; the first landing on Vercel; a TypeScript suite of 11 tests. Pay per token is this pre-period mechanism, extended in the period.

**In the period.** Everything below was built from 14 December ([compare](https://github.com/ALFA117/leash-orbit-mou/compare/3de1e6c...main)).

| New in the period | When | Where |
|---|---|---|
| **The hidden-call hole, found and closed.** We used calls that are signed but never made to move 0.3 USDC on v3 while Pepe was frozen ([`87f84b9d…`](https://stellar.expert/explorer/testnet/tx/87f84b9d8bad220f5efb2cfd9d7492add5d32e0a15791da4d1ea7446b6bcde15)); v4 refuses the same attack with `#4110` | 14 Dec | [in the README](../README.md#the-hole-we-found-in-our-own-policy), `pnpm prove-hidden-call` |
| **`assert_settled` in pepe-account v6.** After the OpenZeppelin checks, the account asks the guard whether an approval is still unused, so a signed tree that hides a deposit approval fails whole | 19 Dec | `contracts/pepe-account` |
| **Direct payments to approved merchants**, up to `max_payment` each, inside the same budget. The guard publishes no event and extends no TTL on them, so the public x402.org facilitator verified and settled one ([`709ead3d…`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e)) | 19 to 21 Dec | `contracts/channel-guard`, `interop/x402` |
| **A real freeze and a pinned voucher key** (v5): `set_frozen` (`#4114`) and the owner's `commitment_key` (`#4115`), so a thief with only Pepe's agent key cannot spend the budget on answers for itself | 18 Dec | `contracts/channel-guard` |
| **The owner CLI**: `pnpm run owner` with the owner's file only (freeze, providers, limits, merchants, terms, `keep-alive`), run on testnet | 22 Dec | `src/owner` |
| **Stellar Registry**: the v6 guard wasm published as `unverified/channel-guard` 0.6.0, same hash as the deployed guard | 21 Dec | [Proof on v6](../README.md#proof-on-v6) |
| **Interop on testnet**: Smart Account Kit 0.11.1 with a canonical OpenZeppelin wallet (v5 and v6), and the official MPP SDK serving and closing channels Pepe opened through channel-guard (v5, and v6 on 25 Dec) | 19 to 25 Dec | `interop/`, [`docs/MPP-INTEROP.md`](MPP-INTEROP.md) |
| Limits per provider (v2, `#4112`) and removed providers get no new money (v3, `#4104`) | 14 Dec | `contracts/channel-guard` |
| Pepe gets its money back alone, and the provider cashes in time | 14 Dec | `src/agent/pepe.ts`, `src/provider/provider.ts` |
| Provider and Pepe rewritten to survive a hostile peer | 14 to 21 Dec | `src/provider`, `src/agent` |
| An OpenAI-style API, so existing apps can pay per token by changing one line | 16 Dec | `src/gateway`, `examples/` |
| CI, a guide to reuse the policy, the video and the recorded proof | 14 to 22 Dec | `.github`, `docs/` |
| An open local model (Qwen2.5-1.5B with llama.cpp) instead of the paid model API of 13 December | 14 Dec | `src/lib/llm.ts` |
| Three new attacks (6 on v5, 7 and 8 on v6; 8 to 11 in all), a control payment, the public try box and its real capped send (live on the hosted site since 2026-12-24 21:20 UTC, first send [`7d4a535e…`](https://stellar.expert/explorer/testnet/tx/7d4a535e07a1e645d50fe7f3cb4209ac40176d72ef7c4700953f4b16a1c70764)) | 18 to 24 Dec | `src/demo/attacks.ts`, `src/live` |
| The no-Rust deploy (`--wasm-hash`), the fresh-deploy workflow and the prompt-injection test | 19 to 24 Dec | `scripts/deploy-testnet.sh`, `.github/workflows`, `src/demo/injection.ts` |

In numbers: channel-guard went from v1 to v6 and from 16 to 112 contract tests; pepe-account gained 9 tests of its own; the TypeScript tests went from 11 to 615; the attacks went from 8 to 11. [CHANGELOG.md](../CHANGELOG.md) has the details by date.

## Versions

channel-guard cannot be upgraded in place, so each version is a new deployment with a new account. Earlier transactions stay on testnet. The full contract IDs of v1 to v5 are in `deployments/testnet.v1.json` to [`testnet.v5.json`](../deployments/testnet.v5.json); the clean-clone deployment is recorded only in this table:

| Version | channel-guard | Pepe's account | What ran on it |
|---|---|---|---|
| v1 | [`CDZX7P…BZXD`](https://stellar.expert/explorer/testnet/contract/CDZX7PFIEDTRNWACWXERMRVTQEMANHM2MBCTTIIV4DCL5PWIROVJBZXD) | [`CCCMMY…6A3Z`](https://stellar.expert/explorer/testnet/contract/CCCMMYNK547KDFQJRUJ5YHYEXHEXUG5SE4UKPRKTB5CL7A5CVLLW6A3Z) | the full cycle, Provider B, reclaim, fair close, the daily limit |
| v2 | [`CBDU66…33ZP`](https://stellar.expert/explorer/testnet/contract/CBDU66XEHS7Z4YABQRANQWNCBKVKLUDR645O2PVWENACQZWRJDB333ZP) | [`CANCCR…LHBE`](https://stellar.expert/explorer/testnet/contract/CANCCRGWXQJLPJKM6DVYQ3R5YLMCEJYWWRMXIN42P7YTPCNRHVRDLHBE) | the limit for each provider |
| v3 | [`CCPOFG…QLJT`](https://stellar.expert/explorer/testnet/contract/CCPOFGYQ6EZULQ2Y5HZYIJ3TY3KOND6SBQUJKGH76SMMYCXU2B2XQLJT) | [`CAOWSL…7XBR`](https://stellar.expert/explorer/testnet/contract/CAOWSLZK6CJBAMLKHYCD2WNRFQEQ2CPKPAYI3C75W2Z2J4IELYLD7XBR) | the removed provider, the emergency stop ([`testnet.v3.json`](../deployments/testnet.v3.json)) |
| v4 | [`CB7XM6…6K54`](https://stellar.expert/explorer/testnet/contract/CB7XM6RBV7XFTNJU77RLPRVJOFST2MKDP2N74NADK2R2ELMKRIKP6K54) | [`CDTPMH…3RUH`](https://stellar.expert/explorer/testnet/contract/CDTPMHO3SDJA2V2A2GNVX4AJKA56Y4OUTQVSQF7MC5KM4HU2WRJA3RUH) | the hidden-call fix and the run with a real model |
| v4, clean clone | [`CDQ245…EHXH`](https://stellar.expert/explorer/testnet/contract/CDQ245MNGY2FOUMMORLB3XIUJTDPOAQI4VAP2HNPQDG4UX6IMZ3HEHXH) | [`CCXG67…MIUS`](https://stellar.expert/explorer/testnet/contract/CCXG67RO35WXYRK2VL42SKP52QTYBBU4BNBTRNZTYZEPNPVNCUHBMIUS) | a second deployment from a clean clone, used for the earlier v4 video |
| v5 | [`CCRPOT…TGZG`](https://stellar.expert/explorer/testnet/contract/CCRPOTAZQCY4NLIEPEPE6EIDMZYBB6VFKPOLGPRGANDQWDXJS3TYTGZG) | [`CAER4I…EYWU`](https://stellar.expert/explorer/testnet/contract/CAER4IQ77MFMEAFTNLNFX5T3BOSOTJWGZVUFQ5K5TN6QQVBBHHY3EYWU) | the freeze flag, the pinned voucher key, the video, the MPP SDK runs and the first Smart Account Kit run. Public Pepe on v5: [`CAUV3X…SJX4`](https://stellar.expert/explorer/testnet/contract/CAUV3XJBHG6FWWFWWRCJ6LWJ5MQYHZZ6JRCKQ6IFUWZODXOIVAZYSJX4) (`deployments/*.v5.json`) |

On the day v6 was deployed (`pnpm attacks`, 2026-12-22 UTC), the 9 attacks of v5 were run on it: 9 of 9 blocked; the direct transfer is now `#4116`. The 11-attack run of 2026-12-23 is in the README.

## One full cycle on v4, with a real open model (2026-12-14)

| Step | Transaction |
|---|---|
| Pepe's agent key opens a 0.5 USDC channel, checked by channel-guard | [`510a6ec6…`](https://stellar.expert/explorer/testnet/tx/510a6ec63c420659bcd729838eb69cc0e5194ac4db25cd451e04e4a918e3eb18) |
| Three answers from Qwen2.5-1.5B, running locally: 176 tokens paid with 143 vouchers. The model itself counted 172 | none: all off-chain |
| Provider closes the channel with the last voucher (0.0176 USDC to provider, the rest back to Pepe) | [`5fbdc112…`](https://stellar.expert/explorer/testnet/tx/5fbdc112bc71492c884f902bfc186a93432c7d5a579cb29d2b2c5d22cfed77ef) |

## Version 5

Version 5 (2026-12-18): the freeze is its own flag, and the owner pins the key that signs Pepe's payments.

| Step | Transaction |
|---|---|
| Pepe opens a 0.5 USDC channel to Provider A, with the payment key the owner pinned | [`c7d8da18…`](https://stellar.expert/explorer/testnet/tx/c7d8da1854123f679307e6cd1c8f3c671b78715cb0b7651e1dc69765b8f53774) |
| A channel whose payments a key made by the thief would sign | refused in simulation with `#4115 CommitmentKeyNotApproved`, so no transaction |
| The owner freezes Pepe (`set_frozen`) | [`c49c6f4e…`](https://stellar.expert/explorer/testnet/tx/c49c6f4ebc1793c5ced25c0dd253c55db05bdc3abd12f4ddd7801459394668b3) |
| While frozen, Pepe asks Provider B: the new channel is refused; Pepe's key tries to unfreeze itself | refused in simulation (`#4114 Frozen`, contract re-entry), so no transaction |
| Still frozen, Pepe closes its channel: 0.0032 USDC to Provider A, 0.4968 back to Pepe | [`046ced13…`](https://stellar.expert/explorer/testnet/tx/046ced13017871d78be3d08188c533ced1bfd741d3c619afd581f683401625f2), [`e847f453…`](https://stellar.expert/explorer/testnet/tx/e847f453e495c8a9d72f44a9de6326d519b00d565eb538aba61de86a5547f058) |
| The owner unfreezes Pepe. The provider list was never touched | [`e181bd68…`](https://stellar.expert/explorer/testnet/tx/e181bd68356a3589747d47fa0a8cf0ce691ead768fe382e24de58ab1925d194e) |

## v4 from a clean clone

We tested v4 from a clean clone on 2026-12-14. One command deployed a new account ([`CCXG67RO…`](https://stellar.expert/explorer/testnet/contract/CCXG67RO35WXYRK2VL42SKP52QTYBBU4BNBTRNZTYZEPNPVNCUHBMIUS)), had the owner approve the second provider ([`db7ad405…`](https://stellar.expert/explorer/testnet/tx/db7ad405ed4cbf301b9d00245c6bdc719078d3b0458e163a3074c556ab5ec309)), paid Provider B 40 tokens with 26 vouchers, and blocked attack 01 with `#4104`.

## Transactions recorded on 14 December 2026 (Mexico City time), in the period

| Step | Transaction |
|---|---|
| The owner's key approves a second provider in channel-guard (`set_providers`) | [`c625d770…`](https://stellar.expert/explorer/testnet/tx/c625d77015e062e2e64397a35fca536a37f513193daa5de290ccc61b8535f556) |
| Pepe opens a channel to Provider B; spent today goes from 2 to 2.5 of 5 USDC, one budget for both | [`709cf424…`](https://stellar.expert/explorer/testnet/tx/709cf424212eecda4b364acc39f8b3d24d0cf22d40e50b1c6ba6064391f17789) |
| Provider B settles 162 tokens (97 vouchers) | [`2f492d43…`](https://stellar.expert/explorer/testnet/tx/2f492d434793f4c7b4db3b969b9f5a4c7f5eedd435156d3aee7ebe62b904d781) |
| Provider vanished: Pepe starts the close alone | [`41bc8cdf…`](https://stellar.expert/explorer/testnet/tx/41bc8cdf7331807e7ee29df1e9a6f1021edf8f9d3f8c6d122e7bc93977e24279) |
| 12 ledgers later Pepe takes its 0.5 USDC back | [`2fa331ec…`](https://stellar.expert/explorer/testnet/tx/2fa331ec156a4171cd9a44c88868226e5e24bb71f18359c69db5f14be5536daa) |
| Pepe closes alone while the provider is online: open [`dbc7de5f…`](https://stellar.expert/explorer/testnet/tx/dbc7de5fb77c16c561d3523137bb9b7f011ce744b2429365be96800a9aca82da), close_start [`1d564ca9…`](https://stellar.expert/explorer/testnet/tx/1d564ca97e9f9cb2dadae98869cc454c6ff3af774c63ec4192754af8984e23d9). Two ledgers later the provider's watcher cashes 0.012 USDC for 120 tokens and the same close returns 0.488 to Pepe | [`722af75c…`](https://stellar.expert/explorer/testnet/tx/722af75c6d85fa837d607d35b22b2f6beea30ddd94b8ecad870ebf427f142d66) |
| Pepe's key tries to raise its own daily limit to 50 USDC | refused in simulation (contract re-entry), so no transaction |
| The owner's key raises the limit to 6 USDC, then sets it back to 5 | [`bacde5f3…`](https://stellar.expert/explorer/testnet/tx/bacde5f31e16142cccda8c85db0265d930c1c41b950a2cc03388ddcd14d2933b), [`836183e7…`](https://stellar.expert/explorer/testnet/tx/836183e7c4bab6c1c91ff91a5d7810d6dc9ebf33ed6f401787a22309f75b3a80) |
| A limit for each provider (v2): the owner's key caps Provider B at 0.4 USDC a day (`set_provider_limit`) | [`15988527…`](https://stellar.expert/explorer/testnet/tx/15988527c7672e4a0927ee0c11203095f9807dcb9c23afeba3900bcf74ab5f75) |
| Pepe's 0.5 USDC channel to Provider B | refused in simulation with `#4112 ProviderBudgetExceeded`, so no transaction |
| Provider A, with no cap of its own, still gets its 0.5 USDC channel | [`9c1a3eac…`](https://stellar.expert/explorer/testnet/tx/9c1a3eac8d84c164ce88737fa839bac1111eb39a2e74edf2e5721a007c86969d) |
| Pepe's key tries to lift Provider B's cap to 100 USDC | refused in simulation (contract re-entry), so no transaction |
| The owner removes the cap (0); the same channel to Provider B now opens | [`7158d845…`](https://stellar.expert/explorer/testnet/tx/7158d845b5e120818b0af3d114f7459b0c656e10944d9cc2af51c86b2b36071d), [`a4882bf7…`](https://stellar.expert/explorer/testnet/tx/a4882bf78db2609268793e54be2bdc87eec3e905ad6d958497585fb0f4035c79) |
| Removed provider (v3, `pnpm prove-revoke`): Pepe opens a 0.1 USDC channel to Provider B, then the owner removes Provider B | [`3de37e28…`](https://stellar.expert/explorer/testnet/tx/3de37e28accdf31a5b64bbf2d80cddf2656056af33ad4b884efa382829a69300), [`0de6d369…`](https://stellar.expert/explorer/testnet/tx/0de6d3691c041f4a5368c1ef3b7305a1542852704cb524081900b064577441d9) |
| Pepe's key tries to top up that channel | refused in simulation with `#4104 ProviderNotApproved`, so no transaction |
| Pepe closes it alone and takes the 0.1 USDC back; the owner approves Provider B again | [`9b90f9e1…`](https://stellar.expert/explorer/testnet/tx/9b90f9e1e12543a05c7b03527196b6f5cac10062f9b8f2c77c1eb1bc5f7c4671), [`2f21318e…`](https://stellar.expert/explorer/testnet/tx/2f21318e7520ae7f919bc129fb396680b4cc956f2dfe6e0e77ace33ac79d3d37), [`20087665…`](https://stellar.expert/explorer/testnet/tx/2008766502cf4d6354818cecd9691f00acfb18683708c3af5fd588e9dec88128) |
| Emergency stop (v3, an empty provider list then; v5 has its own flag): the owner freezes Pepe | [`828d6237…`](https://stellar.expert/explorer/testnet/tx/828d623721ebb0c7d27448725aa890b1c2f1c43db5ddea688c4fd1871de63849) |
| While frozen, Pepe's key tries a new channel, and tries to unfreeze itself | both refused in simulation (`#4104`, contract re-entry), so no transaction |
| Still frozen, Pepe closes its open channel: 0.008 USDC to Provider A, 0.492 back to Pepe | [`90e579b3…`](https://stellar.expert/explorer/testnet/tx/90e579b3e1c69f0ac11e7ff0269cde38a777c8cb4fb9b03df21e42700ede69e8), [`4b404fb7…`](https://stellar.expert/explorer/testnet/tx/4b404fb7c878a50bcef799e5ae31b60518fa597cd5651459c30c0e7409033b5d) |
| The owner unfreezes Pepe, and it opens a channel again | [`26b04f0c…`](https://stellar.expert/explorer/testnet/tx/26b04f0c1166880cd33dfbf0a8ecf49316c1baf8b1c8f19ab51da3edd4336d74), [`ad71c2fb…`](https://stellar.expert/explorer/testnet/tx/ad71c2fba128f130a2393203dfef8a4e29efa40c20d6d0bb42f7226b462d4c00) |

**Before the period, on v1** (13 December, 22:45 to 22:53 Mexico City time; 14 December, 04:45 to 04:53 UTC): first channel opened through the guard [`82f3c149…`](https://stellar.expert/explorer/testnet/tx/82f3c14931fa7d584bd2c585ae3015deb0f40a79430956132d5f9a2b59568072); from the demo page, open [`17bb2e85…`](https://stellar.expert/explorer/testnet/tx/17bb2e85f08bd1b3b93749efa3c0fa93df9416dbd4ef93f5059dbb434b07e80e), 162 tokens with 97 vouchers, then close [`fb74258b…`](https://stellar.expert/explorer/testnet/tx/fb74258b67e952281fd71021c05395d694f7facbaa557c6391b1f7ffdc99422e).
