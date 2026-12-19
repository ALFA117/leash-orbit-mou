<img src="web/logo.svg" alt="Leash Orbit Mou logo: a planet with a ring and a small moon on a yellow square" width="96">

# Leash Orbit Mou

**Your AI agent pays per token. You set the limit, on-chain.**

Give an AI agent a wallet, and one prompt injection can spend all of it. Paying per token on-chain would also mean one transaction per token. Leash Orbit Mou fixes both on Stellar:

- **Pay per token, off-chain.** Pepe, our agent, signs a voucher for every batch of tokens it receives, in about 1 ms. A thousand tokens cost two transactions instead of a thousand.
- **An on-chain leash.** Pepe pays from an OpenZeppelin smart account guarded by our Soroban policy, **channel-guard**. Even with Pepe's key, nobody can pay a provider the owner did not approve, go over the daily budget, or move money outside a payment channel.
- **Try to break it yourself.** A second Pepe's key is [public on purpose](deployments/public-pepe.json). Ask it to pay anyone [from the landing page](https://leash-orbit-mou.vercel.app/#try) and channel-guard answers on testnet.

**[Watch the 3-minute video](docs/demo.mp4)** · **[Landing page](https://leash-orbit-mou.vercel.app)** · **[Submission text](SUBMISSION.md)** · Built for Stellar Hacks: Full Orbit, testnet only.

## Check it in 7 minutes

| Time | Do this | You see |
|---|---|---|
| 3 min | Watch the [demo video](https://leash-orbit-mou.vercel.app/demo.mp4) | the live demo on testnet, uncut |
| 1 min | Open the [landing page](https://leash-orbit-mou.vercel.app) and click any transaction | real payments on stellar.expert |
| 1 min | [Try to make Pepe overspend](https://leash-orbit-mou.vercel.app/#try): pick a receiver and an amount | channel-guard answering on testnet, with a key that is public on purpose |
| 1 min | `pnpm install && pnpm test` (Node 22.12+ only) | 51 tests, including hostile agents and hostile providers |
| 1 min | Read [the hole we found in our own policy](#the-hole-we-found-in-our-own-policy) | the same attack working on v3 and refused on v4 |

To run everything yourself, with your own contracts on testnet:

```bash
./scripts/run.sh   # then open http://localhost:8787
```

## Use it in your own app

`pnpm gateway` gives you an OpenAI-style API on your machine. An app that already uses the OpenAI SDK changes one line, and Pepe pays for each answer per token, inside the limits its owner set on-chain:

```ts
const ai = new OpenAI({ baseURL: "http://127.0.0.1:8788/v1", apiKey: "not-needed" });
```

Try it with three terminals: `pnpm demo`, `pnpm gateway`, `pnpm example`. The last one is [a small app](examples/openai-app.ts) written with the official SDK.

- **Streaming and full conversations work.** Each answer also says what it cost, in a `leash` field.
- **The channel refills itself.** When too little is left for the next answer, Pepe tops the channel up, and channel-guard counts that in the same daily budget.
- **If the leash refuses, the app gets a normal error:** HTTP 402 with the reason, for example `channel-guard #4104 ProviderNotApproved`. The leash acts on-chain, so it refuses when Pepe needs a new channel or a top-up. Money already in an open channel can still pay that approved provider, up to the deposit.
- **If the app hangs up, the spending stops.**
- **Only this machine can use it.** Other web pages are refused. Set `LEASH_GATEWAY_KEY` to also require a key from local apps.

On testnet (2026-12-16), three requests, two of them from the example app: Pepe opened a 0.02 USDC channel ([`24c89d68…`](https://stellar.expert/explorer/testnet/tx/24c89d687f886b02aec437829a5a4a311ab81c92051e95d9ef01ab2e27e3d298)), topped it up by itself ([`c7683c60…`](https://stellar.expert/explorer/testnet/tx/c7683c600f21697354ca816527103aca61921ec656608565156f202f22af8eae)), and the provider cashed 0.0031 USDC for 31 tokens ([`1ef18c39…`](https://stellar.expert/explorer/testnet/tx/1ef18c39c38ffb09a3f2c736e5f56444952d49c4f0feef8c7edcf5d64f8cdf32)). Then the owner froze Pepe ([`a25abb17…`](https://stellar.expert/explorer/testnet/tx/a25abb173223e5b42651aab310e61abb038dd7798f91ef9f865913b99c2e11d8)) and the next request, which needed a top-up, got the 402.

**Not supported yet, and refused with a clear error:** tools, images, JSON mode, `stop` and several answers per request. `temperature` and similar settings are ignored. `max_tokens` goes up to 2,048 and a conversation up to 20,000 characters. One channel serves one answer at a time, so simultaneous requests wait their turn.

## The problem

1. **Paying per token on-chain is impossible as-is.** An answer has hundreds of tokens. One payment per token means one transaction per token: too slow and too expensive.
2. **Giving money to an AI agent is dangerous.** A prompt-injected agent spends whatever its key can reach. Today's answer is "give it a small hot wallet", which still loses everything in it.
3. **Existing smart-account policies cannot fix both at once.** OpenZeppelin's `spending_limit` and `recipient_guard` policies check plain transfers to known addresses. A payment channel is a **new contract address every time**, created inside the same transaction that funds it. An allowlist of addresses cannot contain an address that does not exist yet.

## Who it is for

- **People who run agents that buy inference, data or API calls.** They want to give an agent money and go to sleep. The most a stolen key can lock up in a day is the daily budget, and only in channels to providers they chose.
- **Providers that sell by usage.** They get paid while they stream, need no accounts or card details, and risk about 32 unpaid tokens on a channel.
- **Stellar developers.** channel-guard is a separate policy contract for any OpenZeppelin smart account, not tied to our demo or to AI. [How to use it in your account](docs/USE-CHANNEL-GUARD.md).

When not to use it: for a single purchase, a normal payment is simpler, because a channel costs two transactions. We have not tested this with paying customers yet.

## What already exists, and what is new

Stellar already has good ways for an agent to pay. They solve how the money moves. channel-guard solves how much an agent with a stolen key can do through a channel.

| | Pays per | On-chain cost | Who limits the agent |
|---|---|---|---|
| [x402](https://stellar.org/x402) | request | settled through a facilitator | smart account policies can be added; they check plain transfers |
| [MPP channel](https://developers.stellar.org/docs/build/agentic-payments/mpp/channel-guide) | request, with off-chain vouchers | open and close | the guide describes no limit on the agent's key |
| OpenZeppelin `spending_limit`, `recipient_guard` | not a payment method | none | the policy, for transfers to addresses known in advance |
| **This project** | batch of tokens, while the answer streams | open and close | **channel-guard: approved providers, daily budget, limit per provider and freeze, for channels that do not exist yet** |

We use the same channel contracts as MPP, so channel-guard can protect that kind of channel too. We have not tested it with the MPP SDK.

**Use x402 for one-off requests.** A channel pays off with repeated, small payments. In our recorded run, 143 payments for 176 tokens needed 2 transactions, with 0.138 XLM in testnet fees for both. One transaction per payment would have been 143.

## Built during the submission period

<details><summary>Show the table of what was built from 2026-12-14</summary>

The first version was written on 13 December, the day before the period opened. From 14 December:

| New | Where |
|---|---|
| Three new versions of channel-guard: limits per provider, removed providers, and the hidden-call fix. 16 new contract tests | `contracts/channel-guard` |
| Pepe gets its money back alone, and the provider cashes in time | `src/agent/pepe.ts`, `src/provider/provider.ts` |
| The owner's controls: daily limit, provider limits, second provider, freeze | `src/owner`, demo page |
| Provider and Pepe rewritten to survive a hostile peer. 38 of the 49 TypeScript tests are new | `test/` |
| An OpenAI-style API, so existing apps can pay per token by changing one line | `src/gateway`, `examples/` |
| CI, a guide to reuse the policy, the video and the recorded proof | `.github`, `docs/` |

[CHANGELOG.md](CHANGELOG.md) has the details and the commits.

</details>

## What we built

| Piece | What it does |
|---|---|
| **channel-guard** (new, ours) | A policy for OpenZeppelin smart accounts. Inside `__check_auth`, it reads the whole authorization tree of `factory.open(...)`. It predicts the channel address the factory will deploy and checks the provider, token, refund wait and daily budget, plus the owner's optional daily limit for that one provider. Then it allows exactly one USDC transfer, of exactly that amount, into exactly that channel. It remembers which channels Pepe opened, so later `top_up`, `close_start` and `refund` calls on them work, and anything else is refused. |
| **Pepe's smart account** | OpenZeppelin `stellar-accounts` 0.8. Rule 0 belongs to the human owner (no limits). Rule 1 belongs to the agent key and has channel-guard attached. |
| **Payment channels** | stellar-experimental's one-way channel and factory, moved to soroban-sdk 28. |
| **Provider** | Streams LLM tokens over a WebSocket (an open model on your own machine, or any server with an OpenAI-style API). It requires a signed voucher for every batch, verifies it locally in about a millisecond, and stops at 32 unpaid tokens, counted for the channel and not for each request. It serves only channels that run the known contract code. It cashes out by closing the channel with the best voucher. |
| **Pepe** | Counts the tokens it actually received and signs a cumulative voucher for exactly that. It refuses inflated claims and stops at a per-request cap. |
| **Demo page** | Live counters (vouchers signed vs on-chain transactions), the leash state, eight attack buttons, and links to stellar.expert. |

### How it fits together

```mermaid
sequenceDiagram
    autonumber
    actor Owner as Owner (rule 0)
    participant Pepe as Pepe (agent key, rule 1)
    participant Acct as Pepe's smart account
    participant Guard as channel-guard
    participant Chan as Payment channel
    participant Prov as Provider
    Owner->>Guard: set_providers / set_daily_limit (only the owner can)
    Pepe->>Acct: factory.open(provider, 0.5 USDC)
    Acct->>Guard: __check_auth: approved provider? USDC? budget? refund wait?
    Guard-->>Acct: allow one transfer into the predicted channel
    Acct->>Chan: deposit 0.5 USDC (1 transaction)
    loop every batch of tokens, off-chain
        Prov-->>Pepe: tokens over WebSocket
        Pepe->>Prov: signed voucher for exactly what arrived (about 1 ms)
    end
    Prov->>Chan: close with the last voucher (1 transaction)
    Chan-->>Prov: what Pepe owes
    Chan-->>Acct: the rest
    Note over Pepe,Chan: Provider vanished? Pepe calls close_start, waits 12 ledgers, then refund.
```

## The hole we found in our own policy

`__check_auth` receives every call the agent signed, **even calls the transaction never makes**. Until v4, channel-guard did not account for that. A thief with Pepe's key could:

1. sign a harmless `close_start` with a hidden `top_up` under it, and the policy approved that deposit;
2. wait, even until the owner had frozen Pepe;
3. use the saved approval to move the money.

The money could only reach a channel of a provider that was approved at the time, but it got past the freeze. We ran it on testnet with real keys:

| | Hidden call signed | Owner freezes | The thief moves 0.3 USDC |
|---|---|---|---|
| v3 | [`d6eabb87…`](https://stellar.expert/explorer/testnet/tx/d6eabb87f2139d49888742f9e21fc26a39ffb84fda643246b70722b458042515) | [`796e3ee9…`](https://stellar.expert/explorer/testnet/tx/796e3ee9d63363a3654ea3cd45ce2f50e1119dd727e4f2b2770209b01638aa6d) | **it worked**: [`87f84b9d…`](https://stellar.expert/explorer/testnet/tx/87f84b9d8bad220f5efb2cfd9d7492add5d32e0a15791da4d1ea7446b6bcde15) |
| v4 | [`19de43ac…`](https://stellar.expert/explorer/testnet/tx/19de43ac0160b94d05294db08f10257dc85c3853804715a6e276fd5e6774366a) | [`9337ac6e…`](https://stellar.expert/explorer/testnet/tx/9337ac6e44b71f753f7b2cd34978c42811b2b28e25251a89def7a128d999c487) | **refused**: `#4110 UnexpectedTransfer` |

In v4 an approval is only valid in the ledger that wrote it, the transfer checks the provider again, and a channel cannot be recorded twice. Four contract tests cover it, and `pnpm prove-hidden-call` repeats it on testnet. Any policy that keeps state between contexts should check for this.

## Why this is hard

- **A policy that authorizes contracts that don't exist yet.** channel-guard recomputes the factory's deployment salt (`sha256(DeploymentSaltPreimage(from, salt))`). It asks the host for the address `with_address(factory, salt).deployed_address()` will produce, then pins the inner `__constructor` and `transfer` contexts to it. The order matters: the guard sees `open` → `__constructor` → `transfer` and must refuse any transfer it did not arm itself.
- **Signing smart-account auth from JavaScript with stellar-sdk 17.** The OZ account wants an `AuthPayload` with one context rule id per authorization context, and a digest over `AuthDigestPreimage{account, signature_payload, context_rule_ids}`. `src/lib/soroban.ts` builds both and plugs them into `authorizeEntry` as a custom signature.
- **Paying per token at network speed.** The official MPP SDK prepares each commitment with an RPC simulation (~400 ms per payment in our test). We build the commitment bytes locally (an XDR `ScVal` map, keys sorted, domain `chancmmt`, network hash) and sign them in **about 1 ms** (0.88 ms on average in the recorded run on the landing). The channel contract accepts these signatures.
- **Errors that hide.** A policy failure inside `__check_auth` surfaces only as `Error(Auth, InvalidAction)`. We read the diagnostic events to recover the guard's own error code, so the demo can say *why* each attack failed.

## Proof on testnet

Contracts on testnet now (v5, `deployments/testnet.json`, deployed 2026-12-18). The [demo video](https://leash-orbit-mou.vercel.app/demo.mp4) was recorded on them:

| Contract | ID |
|---|---|
| channel-guard (ours) | [`CCRPOTAZQCY4NLIEPEPE6EIDMZYBB6VFKPOLGPRGANDQWDXJS3TYTGZG`](https://stellar.expert/explorer/testnet/contract/CCRPOTAZQCY4NLIEPEPE6EIDMZYBB6VFKPOLGPRGANDQWDXJS3TYTGZG) |
| Pepe's smart account | [`CAER4IQ77MFMEAFTNLNFX5T3BOSOTJWGZVUFQ5K5TN6QQVBBHHY3EYWU`](https://stellar.expert/explorer/testnet/contract/CAER4IQ77MFMEAFTNLNFX5T3BOSOTJWGZVUFQ5K5TN6QQVBBHHY3EYWU) |
| Public Pepe (the [try-it box](#attacks-9-of-9-stopped)) | [`CAUV3XJBHG6FWWFWWRCJ6LWJ5MQYHZZ6JRCKQ6IFUWZODXOIVAZYSJX4`](https://stellar.expert/explorer/testnet/contract/CAUV3XJBHG6FWWFWWRCJ6LWJ5MQYHZZ6JRCKQ6IFUWZODXOIVAZYSJX4) |
| Channel factory | [`CAGHXBR44CYEZVJ3NWGDWDWVE5XV3BU3CKQEA2J2H46H2NTRWZHR6HN4`](https://stellar.expert/explorer/testnet/contract/CAGHXBR44CYEZVJ3NWGDWDWVE5XV3BU3CKQEA2J2H46H2NTRWZHR6HN4) |
| Ed25519 verifier | [`CAXSOQDWO3QIIFZQP5PO5MAPAG2UMIP3XZAGC664JRRLV5BSV6MHJA5W`](https://stellar.expert/explorer/testnet/contract/CAXSOQDWO3QIIFZQP5PO5MAPAG2UMIP3XZAGC664JRRLV5BSV6MHJA5W) |
| USDC (Circle testnet SAC) | [`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`](https://stellar.expert/explorer/testnet/contract/CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA) |

**Same bytes as the source.** `stellar contract build --locked` (stellar-cli 30) at this commit gives a `channel_guard.wasm` with SHA-256 `ec8376e68a8babc38b8cfe70c45c86fc4eb514d7826f9bb9bc8fde1f309ee63e`, the same bytes that `stellar contract fetch --id CCRPOTAZ… --network testnet` returns for the deployed guard.

channel-guard cannot be upgraded in place, so each version is a new deployment with a new account. Earlier transactions stay on testnet:

| Version | channel-guard | Pepe's account | What ran on it |
|---|---|---|---|
| v1 | [`CDZX7P…BZXD`](https://stellar.expert/explorer/testnet/contract/CDZX7PFIEDTRNWACWXERMRVTQEMANHM2MBCTTIIV4DCL5PWIROVJBZXD) | [`CCCMMY…6A3Z`](https://stellar.expert/explorer/testnet/contract/CCCMMYNK547KDFQJRUJ5YHYEXHEXUG5SE4UKPRKTB5CL7A5CVLLW6A3Z) | the full cycle, Provider B, reclaim, fair close, the daily limit |
| v2 | [`CBDU66…33ZP`](https://stellar.expert/explorer/testnet/contract/CBDU66XEHS7Z4YABQRANQWNCBKVKLUDR645O2PVWENACQZWRJDB333ZP) | [`CANCCR…LHBE`](https://stellar.expert/explorer/testnet/contract/CANCCRGWXQJLPJKM6DVYQ3R5YLMCEJYWWRMXIN42P7YTPCNRHVRDLHBE) | the limit for each provider |
| v3 | [`CCPOFG…QLJT`](https://stellar.expert/explorer/testnet/contract/CCPOFGYQ6EZULQ2Y5HZYIJ3TY3KOND6SBQUJKGH76SMMYCXU2B2XQLJT) | [`CAOWSL…7XBR`](https://stellar.expert/explorer/testnet/contract/CAOWSLZK6CJBAMLKHYCD2WNRFQEQ2CPKPAYI3C75W2Z2J4IELYLD7XBR) | the removed provider, the emergency stop |
| v4 | [`CB7XM6…6K54`](https://stellar.expert/explorer/testnet/contract/CB7XM6RBV7XFTNJU77RLPRVJOFST2MKDP2N74NADK2R2ELMKRIKP6K54) | [`CDTPMH…3RUH`](https://stellar.expert/explorer/testnet/contract/CDTPMHO3SDJA2V2A2GNVX4AJKA56Y4OUTQVSQF7MC5KM4HU2WRJA3RUH) | the hidden-call fix and the run with a real model |
| v4, clean clone | [`CDQ245…EHXH`](https://stellar.expert/explorer/testnet/contract/CDQ245MNGY2FOUMMORLB3XIUJTDPOAQI4VAP2HNPQDG4UX6IMZ3HEHXH) | [`CCXG67…MIUS`](https://stellar.expert/explorer/testnet/contract/CCXG67RO35WXYRK2VL42SKP52QTYBBU4BNBTRNZTYZEPNPVNCUHBMIUS) | a second deployment from a clean clone, used for the earlier v4 video |

One full cycle on v4, with a real open model (2026-12-14):

| Step | Transaction |
|---|---|
| Pepe's agent key opens a 0.5 USDC channel, checked by channel-guard | [`510a6ec6…`](https://stellar.expert/explorer/testnet/tx/510a6ec63c420659bcd729838eb69cc0e5194ac4db25cd451e04e4a918e3eb18) |
| Three answers from Qwen2.5-1.5B, running locally: 176 tokens paid with 143 vouchers. The model itself counted 172 | none: all off-chain |
| Provider closes the channel with the last voucher (0.0176 USDC to provider, the rest back to Pepe) | [`5fbdc112…`](https://stellar.expert/explorer/testnet/tx/5fbdc112bc71492c884f902bfc186a93432c7d5a579cb29d2b2c5d22cfed77ef) |

Version 5 (2026-12-18): the freeze is its own flag, and the owner pins the key that signs Pepe's payments.

| Step | Transaction |
|---|---|
| Pepe opens a 0.5 USDC channel to Provider A, with the payment key the owner pinned | [`c7d8da18…`](https://stellar.expert/explorer/testnet/tx/c7d8da1854123f679307e6cd1c8f3c671b78715cb0b7651e1dc69765b8f53774) |
| A channel whose payments a key made by the thief would sign | refused in simulation with `#4115 CommitmentKeyNotApproved`, so no transaction |
| The owner freezes Pepe (`set_frozen`) | [`c49c6f4e…`](https://stellar.expert/explorer/testnet/tx/c49c6f4ebc1793c5ced25c0dd253c55db05bdc3abd12f4ddd7801459394668b3) |
| While frozen, Pepe asks Provider B: the new channel is refused; Pepe's key tries to unfreeze itself | refused in simulation (`#4114 Frozen`, contract re-entry), so no transaction |
| Still frozen, Pepe closes its channel: 0.0032 USDC to Provider A, 0.4968 back to Pepe | [`046ced13…`](https://stellar.expert/explorer/testnet/tx/046ced13017871d78be3d08188c533ced1bfd741d3c619afd581f683401625f2), [`e847f453…`](https://stellar.expert/explorer/testnet/tx/e847f453e495c8a9d72f44a9de6326d519b00d565eb538aba61de86a5547f058) |
| The owner unfreezes Pepe. The provider list was never touched | [`e181bd68…`](https://stellar.expert/explorer/testnet/tx/e181bd68356a3589747d47fa0a8cf0ce691ead768fe382e24de58ab1925d194e) |

<details>
<summary><b>All the transactions recorded during the submission period</b> (2026-12-14)</summary>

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

Other runs: first channel opened through the guard [`82f3c149…`](https://stellar.expert/explorer/testnet/tx/82f3c14931fa7d584bd2c585ae3015deb0f40a79430956132d5f9a2b59568072); from the demo page, open [`17bb2e85…`](https://stellar.expert/explorer/testnet/tx/17bb2e85f08bd1b3b93749efa3c0fa93df9416dbd4ef93f5059dbb434b07e80e), 162 tokens with 97 vouchers, then close [`fb74258b…`](https://stellar.expert/explorer/testnet/tx/fb74258b67e952281fd71021c05395d694f7facbaa557c6391b1f7ffdc99422e).

</details>

## Attacks, 9 of 9 stopped

**Try it yourself, no setup.** The landing's [Try to make Pepe overspend](https://leash-orbit-mou.vercel.app/#try) box asks a second smart account, *public Pepe*, to pay whoever and however much you choose. Its agent key is published in [deployments/public-pepe.json](deployments/public-pepe.json) on purpose, and it holds 1,000 testnet USDC under a 0.5 USDC daily budget. The request is signed with that key and simulated in enforcing mode by a small Vercel function ([src/live/try.ts](src/live/try.ts)), so channel-guard answers on testnet and nothing is sent. The function holds no secret of ours. From the command line: `pnpm try-public open random 0.1 12`.

`pnpm attacks` (or the buttons on the demo page) signs each attack with the real keys. It sends each one through simulation in enforcing mode, which runs the same `__check_auth` path the network runs on submit. The contracts refuse eight. The ninth is stopped off-chain by the provider.

| # | Attacker | Attempt | Stopped by |
|---|---|---|---|
| 1 | agent | Open a channel to a provider the owner never approved | channel-guard `#4104 ProviderNotApproved` |
| 2 | agent | Open a 6 USDC channel with a 5 USDC daily budget | channel-guard `#4105 BudgetExceeded` |
| 3 | agent | Pay 1 USDC directly, even to the approved provider | channel-guard `#4110 UnexpectedTransfer` |
| 4 | agent | Open a channel that locks the funds for a year | channel-guard `#4108 WaitTooLong` |
| 5 | agent | Rewrite its own leash (`set_providers`) | Soroban host: contract re-entry refused (the guard is the agent rule's own policy) |
| 6 | agent | Open a channel whose payments are signed by a key the thief made, to spend the budget on itself | channel-guard `#4115 CommitmentKeyNotApproved` (new in v5) |
| 7 | provider | Close Pepe's channel with a voucher it signed itself | channel contract: ed25519 check fails |
| 8 | provider | Replay a voucher Pepe signed for a different channel | channel contract: the commitment binds the channel address |
| 9 | agent | Keep reading tokens without paying | provider cuts the stream at the 32-token credit window |

The tests add attacks that need no chain: a provider that claims more than it delivered, hangs up or sends garbage (`test/pepe.test.ts`), and an agent that sends garbage, opens the same channel twice, asks for free credit again and again, or brings a fake channel (`test/provider.test.ts`).

## How to run

```bash
./scripts/run.sh
```

It needs Node 22.12+ with pnpm. The first run also needs Stellar CLI 30+ and Rust with `wasm32v1-none`, because it deploys your own copy of every contract to testnet: friendbot funds the identities, USDC comes from a swap on the testnet DEX, Pepe's account gets 10 USDC, and the owner approves a second provider. Later runs only start the demo at http://localhost:8787. For real answers, start an open model first, in another terminal: `pnpm llm` runs Qwen2.5-1.5B with llama.cpp (`brew install llama.cpp`; the first run downloads 1.1 GB). It is free and needs no account. A running Ollama is found too, and `LLM_BASE_URL`, `LLM_MODEL` and `LLM_API_KEY` point to any other server with an OpenAI-style API. With no model running, the provider uses mock text and labels it in every answer.

We tested v4 from a clean clone on 2026-12-14. One command deployed a new account ([`CCXG67RO…`](https://stellar.expert/explorer/testnet/contract/CCXG67RO35WXYRK2VL42SKP52QTYBBU4BNBTRNZTYZEPNPVNCUHBMIUS)), had the owner approve the second provider ([`db7ad405…`](https://stellar.expert/explorer/testnet/tx/db7ad405ed4cbf301b9d00245c6bdc719078d3b0458e163a3074c556ab5ec309)), paid Provider B 40 tokens with 26 vouchers, and blocked attack 01 with `#4104`.

**Fair close.** Each provider watches the channels it holds vouchers for. When Pepe starts a close, the provider cashes the last voucher during the 12-ledger window. The same call sends Pepe the rest, so nobody waits and nobody loses money.

**Owner controls.** On the demo page, "Who holds the leash?" changes the daily limit with the owner's key (`set_daily_limit`), or one provider's share of it (`set_provider_limit`, 0 removes the cap). The provider picker shows each cap as "spent/limit today". "Try as Pepe" sends the same call signed with the agent key, and it is refused. An open over a provider's cap fails with `#4112 ProviderBudgetExceeded`, even when the daily budget still has room.

**Emergency stop.** "Freeze Pepe" on the demo page, or `pnpm freeze`, sets channel-guard's frozen flag with the owner's key (`set_frozen`, since v5). Pepe can then open no channel and add no money to one (`#4114 Frozen`), but it can still close channels and get its money back. The provider list, the limits and today's spend are not touched, so `pnpm unfreeze` puts everything back as it was, and approving a provider while frozen does not unfreeze Pepe. Before v5 the freeze emptied the provider list. Money already in an open channel stays spendable until it closes, so follow a freeze with `pnpm reclaim`.

**A second provider.** `pnpm approve-provider` creates a second testnet provider and has the **owner's** key add it to channel-guard. The demo page then shows a picker: Pepe can pay either one, and one daily budget covers both.

**Provider vanished?** `pnpm reclaim` (or the "Reclaim" button on the demo page) gets Pepe's money back without the provider's help. Pepe starts the close and the provider gets 12 ledgers, about a minute, to cash Pepe's last voucher. Then Pepe takes back the rest. channel-guard allows both calls only on channels it saw Pepe open. A recorded run is on the landing page.

**Landing page.** `node scripts/record-proof.mjs` runs the 9 attacks against a running demo and writes `web/proof.json`. `node scripts/build-site.mjs` builds `site/`: the same page in static mode, reading that file, with no server and no keys. Deploy it with `cd site && vercel deploy --prod`.

More commands are in [AGENTS.md](AGENTS.md). What changed and when is in [CHANGELOG.md](CHANGELOG.md). CI runs both test suites on every push. Tests: `cargo test --workspace` (65, including 37 for channel-guard that build real authorization trees; in those tests a stand-in verifier accepts the signatures, and the real Ed25519 verifier is exercised on testnet) and `pnpm test` (51).

## Honest notes

- **Where the keys live.** The demo plays the owner, Pepe and the provider on one machine, so it loads all the keys. `pnpm agent` and `pnpm reclaim` read only Pepe's two files: its agent key (`.env.testnet`) and its payment key (`.env.testnet.vouchers`). In a real deployment, keep the owner's key off Pepe's machine: whoever has it can change every limit.
- **The channel factory has an admin**, who can change the code of future channels. Here it is the deployer's key, which is in no file Pepe reads. The provider refuses channels whose code it does not know.
- **Built with an AI assistant.** Most of the code and docs were drafted with Claude (Anthropic) through Claude Code, and every commit says so. The product itself runs an open model locally. What the AI did and how each claim is checked: [docs/AI-USE.md](docs/AI-USE.md).
- **Every link is checked.** `pnpm verify-live` confirms that the landing, the video and each of the transactions and contracts linked here exist on testnet. It runs every hour on GitHub Actions.
- **Not audited.** We found two holes in our own policy while building it. Do not put real money in it yet.
- **What a stolen key can still do.** Since v5 the owner pins the key that signs Pepe's payments, and it lives in its own file (`.env.testnet.vouchers`), apart from Pepe's agent key. A thief with only the agent key can no longer open a channel and spend the budget on answers for themselves (`#4115`). A thief with both keys still can, up to the daily budget and only with approved providers; they still cannot pay anyone else, go over the budget, or keep the money. After a freeze, money already inside an open channel can still pay that provider, up to the deposit; Pepe or the owner can close it.
- **Timing.** Development started on 13 December 2026, the day before the submission period opened on 14 December, 10:00 (UTC-6). The commit history shows exactly what was written when. The rules score only work done during the submission period; every commit dated 13 December is pre-period work.
- **Reused code.** The payment channel and factory come from [stellar-experimental/one-way-channel](https://github.com/stellar-experimental/one-way-channel) @25dea1b (Apache-2.0, license kept). The smart account and Ed25519 verifier come from [OpenZeppelin stellar-contracts](https://github.com/OpenZeppelin/stellar-contracts) @a6e0042 (MIT). Our changes: soroban-sdk 28 for the channels, and a new constructor for the account. **channel-guard, the TypeScript client, the provider, Pepe and the demo are ours.**
- **Attacks are rejected in simulation.** A transaction that fails auth cannot be assembled for submission, so blocked attacks leave no transaction hash. That is the point: they cost nothing and never reach the ledger.
- **Token counting.** Pepe cannot see the model's own count, so both sides bill an estimate from the exact text delivered: 5 characters per token, so they always agree. In the run above, three answers were billed 65, 36 and 75 tokens, and the model counted 62, 42 and 68. Other models and languages will differ. The model's count is reported alongside.
- **The MPP SDK.** `@stellar/mpp` 0.7.1 on npm fails on Protocol 30 (`unknown StellarValueType member for value 3`; fixed on its `main`, not released). We use the channel contracts directly and build commitments locally instead.

## DESIGN_NOTES

<details>
<summary>Logo, type, color and page structure</summary>

Redesigned on 2026-12-16 and again on 2026-12-17. The first version was hard to read: black capitals, the same thick border on everything, five accent colors and floating coins. The green version fixed the reading but still looked generic and had a weak logo, so three directions were drawn side by side and the black and yellow one was chosen.

| Before | After (light) | After (dark) |
|---|---|---|
| ![before](docs/design/v3-desktop-dark.png) | ![after, light](docs/design/v5-desktop-light.png) | ![after, dark](docs/design/v5-desktop-dark.png) |

**Logo.** `web/logo.svg`. A planet with a ring and a small moon on a yellow square. The planet is the owner, the ring is the leash and the orbit, and the moon is Pepe going around inside it. It keeps its own colors on light and on dark, and reads at 16 px.

**Type.** Figtree for everything, extra bold for the main headline, JetBrains Mono only for code and transaction ids. Four sizes: display, title, heading and body (18 px, 17 px on phones). Nothing is smaller than 14 px, and no text is in capitals.

**Color.** Ink black and one yellow. Black does the work: text and the main button. Yellow is the brand: the logo, the highlight under "You set the limit", the step icons, the budget bar and the code highlights. On dark, the main button and the data turn yellow. Red means an error or a danger. States also carry an icon and a word.

**Buttons.** Three levels. Filled is the one main action (*Watch the demo* on the landing, *Ask and pay* in the demo). Outlined is everything else. A text link, underlined in yellow, is a reference such as a transaction. Red outline is only for *Freeze Pepe*.

**Structure.** The landing opens with the message and the demo video right under it, so the product is the first picture. Then one idea per section: what one answer costs, the four rules, the attacks, what happens when something goes wrong, how to use it. The live demo puts the question on the left, and the counters and the leash on the right.

**Motion.** Only what carries meaning: a result fades in and a payment counter moves. All of it stops with reduced motion.

**Light and dark.** The page follows the system setting until you press the sun or moon button, and then remembers your choice.

</details>

## FIX_NOTES

<details>
<summary>What we fixed and why</summary>

- **The page was hard to read, looked generic and had no real logo.** See DESIGN_NOTES.
- **Security: an approval could be saved and used after a freeze** (v1 to v3). See [the hole we found](#the-hole-we-found-in-our-own-policy).
- **One bad message stopped the provider.** A voucher with an amount that was not a number ended the whole process. Every message is now checked on both sides.
- **Free tokens.** The 32-token credit was counted for each request, so an agent could ask again and again and never pay. A refused second connection also unlocked the channel for a third, so one payment could cover several answers. Credit and the lock now belong to the channel.
- **Fake channels.** The provider now checks the contract's code and that the refund wait leaves time to cash in.
- **A lost voucher could block a channel.** Pepe now saves before it sends, and sends its best voucher again with each request, so both sides agree again.
- **A network error made Pepe open a second channel** and forget the first one, with money inside. It now stops and says why.
- **Pepe waited forever** if the provider hung up.
- **The fee account was also the factory's admin.** It is now a separate account, and each role has its own secrets file.
- **Anyone could close channels on the standalone provider.** Those routes now answer only this machine.
- **Security: a removed provider could still receive money.** `top_up` checked that the channel was known, but not that its provider was still approved. After the owner removed a provider, Pepe's key could keep adding money to a channel opened earlier, up to the daily budget. v1 and v2 have this bug. v3 refuses with `#4104`, and Pepe can still close the channel and get its money back. Two contract tests and `pnpm prove-revoke` cover it.
- At 320 px the "USDC paid" box made the page 5 px too wide. The three boxes now shrink on narrow phones. Earlier checks missed it because they compared against `innerWidth`, which grows with the page; `clientWidth` does not.
- Some texts claimed too much: that every attack is a transaction, and that the contracts stop all eight. Attacks are refused in simulation, and the provider stops the eighth. Texts and video now say so.
- Long labels in the proof lists pushed the transaction chip out of its card at 320 px. The label now wraps and the chip keeps its size.
- When channel-guard refused an open (for example `#4112`), the demo page showed the raw host error. It now names the guard error, the same way the attack cards do.
- **Cancelled answers could lock Pepe out of its channel.** When an app hung up, Pepe did not sign for the last tokens on their way, and the provider counted text it could no longer deliver. After enough cancels, the provider stopped serving the channel. Pepe now settles before it lets go, and undelivered text is not debt. A test cancels 40 answers in a row.
- **Pepe paid about 40% too much with a real model.** Each piece of text was rounded up to a whole token, and models stream one short word at a time. The mock text had hidden it. Both sides now count the whole answer so far.
- `run.sh` stopped with "missing: cargo" when rustup's `~/.cargo/bin` was not on PATH. Both scripts now add it, and only the first run, which deploys, asks for Rust and the Stellar CLI.
- A fresh deployment now approves the second provider itself. It moves the old `data/` folder aside, because channels saved for an earlier deployment belong to another account.
- When Pepe closed a channel alone, the provider lost what Pepe owed it, because nothing cashed the last voucher during the waiting period. Each provider now watches its channels and cashes in time (`Provider.watch`, decided by `shouldCash`, both tested).
- The live demo asked for `/demo-poster.jpg`, which it did not serve (404). The poster and the video are now on the server's fixed list.
- The demo server signs with Pepe's testnet keys, but it listened on every network interface and answered any website. It now listens on `127.0.0.1` only (set `HOST` to change that). It refuses requests whose `Host` is not local (DNS rebinding) or that come from another site (CSRF): by `Origin`, and by `Sec-Fetch-Site` for requests that send no `Origin`, such as an `<img>` pointing at a GET route. WebSocket upgrades included. Questions are capped at 500 characters on the server too.
- Vercel had linked itself to the GitHub repo, so a push deployed the repo root (which has no page) and the landing returned 404. The Git integration is disconnected: only `vercel deploy --prod` from `site/` publishes the landing. The build script keeps `site/.vercel` and writes a `.vercelignore` that leaves out `.env*` files.
- The entrance animation only moves the blocks and never hides them: when the browser pauses animations in a background tab, the content stays visible.
- The attack labels went from 11 px to 12 px, the minimum.
- The data blocks show skeletons while loading. A failed state request shows the cause and a Retry button. The answer area explains what will appear before the first question.
- The mock LLM is named in red at the top, not only inside the answer text.
- The attack score counts blocked attacks out of the ones that have run, not out of eight, so one run never looks like seven leaks.
- Light and dark mode. Before, a dark system setting still showed the light page.
- Added the missing share metadata: a 1200×630 share image (`web/og.png`), an Apple touch icon, a manifest, `robots.txt` (keeps `/api/` out of crawlers) and an SVG icon. These are served from a fixed list in the demo server, so no request path ever reaches the disk.
- An empty question now shows its error under the field (`role="alert"`) instead of in the status line.
- The transaction and contract links, and the channel link, were 30 px tall. They are now 44 px tap targets.
- The budget meter animates with `transform` instead of `width`.
- The static landing page on Vercel has a canonical URL, absolute share-image URLs, a sitemap and `robots.txt`. It says that the data is a recorded testnet run, and links each number to its transaction.

</details>

**Two-minute phone check.** Start the demo with `HOST=0.0.0.0 pnpm demo` on a network you trust, because it signs with the testnet keys. Then open `http://<your-mac-ip>:8787` on the phone.
1. There is no sideways scroll.
2. *Ask and pay* fills the screen width and the answer appears highlighted as it is paid.
3. *Run all 9 attacks* marks all nine as *Blocked*.
4. *Provider cashes out* shows a transaction link that opens stellar.expert.
5. Every button is easy to hit with a thumb.
6. The sun and moon button switches light and dark, and the choice stays after a reload.
7. With *Reduce motion* turned on, nothing on the page moves.

## License

MIT for our code (see [LICENSE](LICENSE)). Vendored contracts keep their own licenses: Apache-2.0 for `contracts/channel*` and MIT (OpenZeppelin) for `contracts/pepe-account` and `contracts/ed25519-verifier`.
