<img src="web/logo.svg" alt="Leash Orbit Mou logo: a planet with a ring and a small moon on a yellow square" width="96">

# Leash Orbit Mou

**Your AI agent pays per token. You set the limit, on-chain.**

Give an AI agent a wallet, and one prompt injection can spend all of it. Paying per token on-chain would also mean one transaction per token. Leash Orbit Mou fixes both on Stellar:

- **Pay per token, off-chain.** Pepe, our agent, signs a voucher for every batch of tokens it receives, in about 1 ms. A thousand tokens cost two transactions instead of a thousand.
- **An on-chain leash.** Pepe pays from an OpenZeppelin smart account guarded by our Soroban policy, **channel-guard**. Even with Pepe's key, money can only go into a payment channel to a provider the owner approved, or straight to a merchant the owner approved, up to a set amount per payment. Both count against one daily budget.
- **Try to break it yourself.** A second Pepe's key is [public on purpose](deployments/public-pepe.json). Ask it to pay anyone [from the landing page](https://leash-orbit-mou.vercel.app/#try) and channel-guard answers on testnet.

**[Watch the 3-minute video](docs/demo.mp4)** · **[Landing page](https://leash-orbit-mou.vercel.app)** · **[Submission text](SUBMISSION.md)** · Built for Stellar Hacks: Full Orbit, testnet only.

The video was recorded on v5 (9 attacks); v6 adds merchant payments and two attacks, see the [proof below](#proof-on-testnet).

**What to judge.** channel-guard v1 (address prediction, approved providers, daily budget, money only into channels, a cap on the refund wait) was written on 13 December, the day before the period opened; judge v2 to v6: [every change since then](https://github.com/ALFA117/leash-orbit-mou/compare/3de1e6c...main) (`3de1e6c` is the last commit before the period). [What was built in the period](#built-during-the-submission-period).

## Check it in 7 minutes

| Time | Do this | You see |
|---|---|---|
| 3 min | Watch the [demo video](https://leash-orbit-mou.vercel.app/demo.mp4) | the live demo on testnet, uncut |
| 1 min | Open the [landing page](https://leash-orbit-mou.vercel.app) and click any transaction | real payments on stellar.expert |
| 1 min | [Try to make Pepe overspend](https://leash-orbit-mou.vercel.app/#try): one tap per case (a stranger, over budget, a thief's key, the approved merchant) | channel-guard answering on testnet, with a key that is public on purpose |
| 1 min | `pnpm install && pnpm test` (Node 22.12+ only) | 246 TypeScript tests, none skipped, including hostile agents and hostile providers |
| 1 min | Read [the hole we found in our own policy](#the-hole-we-found-in-our-own-policy) | the same attack working on v3 and refused on v4 |

To run everything yourself, with your own contracts on testnet:

```bash
pnpm llm           # optional, in another terminal: a free local model (needs brew install llama.cpp, see How to run, step 2)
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
3. **Existing smart-account policies cannot fix both at once.** OpenZeppelin's [`spending_limit`](https://github.com/OpenZeppelin/stellar-contracts/blob/main/packages/accounts/src/policies/spending_limit.rs) caps how much leaves, not where it goes. Its [`recipient_guard`](https://github.com/OpenZeppelin/stellar-contracts/blob/main/packages/accounts/src/policies/recipient_guard.rs) (merged in #1008 and shipped in the [v0.9.0-rc.1](https://github.com/OpenZeppelin/stellar-contracts/releases/tag/v0.9.0-rc.1) pre-release of 4 December 2026; not yet in a stable release or on crates.io) allows transfers to a list of known addresses. A payment channel is a **new contract address every time**, created inside the same transaction that funds it. An allowlist of addresses cannot contain an address that does not exist yet. For direct payments, recipient_guard's own docs suggest it for an AI agent that pays with a token; channel-guard v6 merchants add a cap on each payment and one daily budget shared with the channels under the same policy.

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
| OpenZeppelin `spending_limit`, `recipient_guard` (#1008, pre-release v0.9.0-rc.1) | not a payment method | none | `spending_limit`: the amount only; `recipient_guard`: transfers to addresses known in advance |
| **This project** | batch of tokens, while the answer streams; or one direct payment to an approved merchant | open and close; one transaction per direct payment | **channel-guard: approved providers, approved merchants with a cap per payment, one daily budget, limit per provider and freeze, including for channels that do not exist yet** |

channel-guard does not replace these. We ran it with each of them on testnet:

- **MPP.** We use the same channel contracts as MPP. The official MPP SDK, unmodified, served answers on a channel Pepe opened through channel-guard v5 and closed it on-chain, twice: open [`4f543596…`](https://stellar.expert/explorer/testnet/tx/4f543596d45420a2adbd9f8b3c4d33c6a0aa1e29501ac0672a4aa3bb1b41f2b4) and close [`df7a9efa…`](https://stellar.expert/explorer/testnet/tx/df7a9efa427f9d6094737ece2fcdeec67ad9d8f3f2e65e23b820c4fc3a26fb44), then open [`2e012125…`](https://stellar.expert/explorer/testnet/tx/2e012125dc7ac6e048635d0bc550bfef2722b6ae882f575e9922046690ac0a09) and close [`cf7bc350…`](https://stellar.expert/explorer/testnet/tx/cf7bc3506bae44e7f409c18571d6a281c9712642bda5562099abf3a4762bee6b). The SDK used is an unreleased commit (`59a6c8d`), because the npm release cannot read Protocol 30 ledgers. Our provider now checks vouchers with the same strict ed25519 rules as the network and the SDK. Details: [docs/MPP-INTEROP.md](docs/MPP-INTEROP.md).
- **x402.** On v6, Pepe's leashed smart account paid an approved merchant 0.01 USDC through the public x402.org facilitator, which verified and settled it: [`709ead3d…`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e). The simulated fee was 19,823 stroops (resource fee 19,723 plus 100 for inclusion), under the 50,000-stroop default ceiling of the `@x402/stellar` facilitator (the public facilitator does not publish its own). The same payment to a provider, which is not a merchant, is refused with `#4116 MerchantNotApproved`, and 0.2 USDC, over the 0.1 USDC cap, with `#4117 PaymentTooLarge`. On a direct payment the guard publishes no event and extends no TTL, because x402 facilitators refuse payments that emit any event other than the token's `transfer`. Details: [interop/x402](interop/x402/README.md).
- **Smart Account Kit.** channel-guard v6 was added with the ordinary `add_context_rule` to a wallet running the canonical OpenZeppelin `stellar-accounts` v0.8.0 wasm, deployed and signed with [Smart Account Kit](https://github.com/stellar/smart-account-kit) 0.11.1. The agent rule opened a guarded channel, paid an approved merchant 0.01 USDC directly, was refused a transfer to a stranger (#4116), a payment over `max_payment` (#4117) and a channel to a stranger (#4104), and got its channel money back. Run of 2026-12-23, 03:49–03:51 UTC; every hash is in [interop/sak/result-testnet.v6.json](interop/sak/result-testnet.v6.json). The v5 run of 2026-12-22 is kept in [interop/sak/result-testnet.json](interop/sak/result-testnet.json).

As far as we know, no other smart-account policy guards payment channels that do not exist yet. Tell us if we missed one. That core idea is channel-guard v1, from 13 December; what we built on it during the period is listed in the next section.

**Use x402 for one-off requests.** A channel pays off with repeated, small payments. In our recorded run, 143 payments for 176 tokens needed 2 transactions, with 0.138 XLM in testnet fees for both. One transaction per payment would have been 143. With v6 the same leashed account can do both.

What each step costs today, and the break-even against x402 (a few dozen paid requests on v6 when the open renews nothing, a few hundred when it does): [docs/COSTS.md](docs/COSTS.md), from `pnpm costs`.

## Built during the submission period

channel-guard v1 was written on 13 December, the day before the period opened: address prediction, approved providers, the daily budget, money only into channels (errors #4102 and #4110) and a cap on the refund wait (#4108), with 16 contract tests and 11 TypeScript tests ([the 13 December commits](https://github.com/ALFA117/leash-orbit-mou/commits/3de1e6c), ending at `3de1e6c`). Everything below was built from 14 December ([compare](https://github.com/ALFA117/leash-orbit-mou/compare/3de1e6c...main)). Dates are Mexico City time.

| New in the period | When | Where |
|---|---|---|
| **The hidden-call hole, found and closed.** We used calls that are signed but never made to move 0.3 USDC on v3 while Pepe was frozen ([`87f84b9d…`](https://stellar.expert/explorer/testnet/tx/87f84b9d8bad220f5efb2cfd9d7492add5d32e0a15791da4d1ea7446b6bcde15)); v4 refuses the same attack with `#4110` | 14 Dec | [below](#the-hole-we-found-in-our-own-policy), `pnpm prove-hidden-call` |
| **`assert_settled` in pepe-account v6.** After the OpenZeppelin checks, the account asks the guard whether an approval is still unused, so a signed tree that hides a deposit approval fails whole | 19 Dec | `contracts/pepe-account` |
| **Direct payments to approved merchants**, up to `max_payment` each, inside the same budget. The guard publishes no event and extends no TTL on them, so the public x402.org facilitator verified and settled one ([`709ead3d…`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e)) | 19 to 21 Dec | `contracts/channel-guard`, `interop/x402` |
| **A real freeze and a pinned voucher key** (v5): `set_frozen` (`#4114`) and the owner's `commitment_key` (`#4115`), so a thief with only Pepe's agent key cannot spend the budget on answers for itself | 18 Dec | `contracts/channel-guard` |
| **The owner CLI**: `pnpm run owner` with the owner's file only (freeze, providers, limits, merchants, terms, `keep-alive`), run on testnet | 22 Dec | `src/owner` |
| **Stellar Registry**: the v6 guard wasm published as `unverified/channel-guard` 0.6.0, same hash as the deployed guard | 21 Dec | [Proof on testnet](#proof-on-testnet) |
| **Interop on testnet**: Smart Account Kit 0.11.1 with a canonical OpenZeppelin wallet (v5 and v6), and the official MPP SDK serving and closing channels Pepe opened through channel-guard | 19 to 22 Dec | `interop/`, `docs/MPP-INTEROP.md` |
| Limits per provider (v2, `#4112`) and removed providers get no new money (v3, `#4104`) | 14 Dec | `contracts/channel-guard` |
| Pepe gets its money back alone, and the provider cashes in time | 14 Dec | `src/agent/pepe.ts`, `src/provider/provider.ts` |
| Provider and Pepe rewritten to survive a hostile peer | 14 to 21 Dec | `src/provider`, `src/agent` |
| An OpenAI-style API, so existing apps can pay per token by changing one line | 16 Dec | `src/gateway`, `examples/` |
| CI, a guide to reuse the policy, the video and the recorded proof | 14 to 22 Dec | `.github`, `docs/` |

In numbers: channel-guard went from v1 to v6 and from 16 to 87 contract tests; pepe-account gained 6 tests of its own; the TypeScript tests went from 11 to 246. [CHANGELOG.md](CHANGELOG.md) has the details and the commits.

## What we built

| Piece | What it does |
|---|---|
| **channel-guard** (new, ours) | A policy for OpenZeppelin smart accounts. Inside `__check_auth`, it reads the whole authorization tree of `factory.open(...)`. It predicts the channel address the factory will deploy and checks the provider, token, refund wait and daily budget, plus the owner's optional daily limit for that one provider. Then it allows exactly one USDC transfer, of exactly that amount, into exactly that channel. It keeps a record of each channel Pepe opened (provider, voucher key, salt and rule), so later `top_up`, `close_start` and `refund` calls on it work. Since v6 it also allows a plain USDC transfer to a merchant the owner approved, up to `max_payment` and inside the same daily budget; on such a payment the guard publishes no event and extends no TTL, so x402 facilitators accept it. Anything else is refused. |
| **Pepe's smart account** | OpenZeppelin `stellar-accounts` 0.8. Rule 0 belongs to the human owner (no limits). Rule 1 belongs to the agent key and has channel-guard attached. Since v6, after the OpenZeppelin checks, it calls the guard's `assert_settled` for every rule that carries the guard, so a signed tree that leaves an approved `open` or `top_up` unused fails whole (`#4110`) and nothing is parked for later. It refuses an agent key that is also an owner (`#4200 AgentIsOwner`). |
| **Payment channels** | stellar-experimental's one-way channel and factory, moved to soroban-sdk 28. |
| **Provider** | Streams LLM tokens over a WebSocket (an open model on your own machine, or any server with an OpenAI-style API). It requires a signed voucher for every batch, verifies it locally in about a millisecond with the same strict ed25519 rules the network uses, and stops at 32 unpaid tokens, counted for the channel and not for each request. It serves only channels that run the known contract code. It cashes out by closing the channel with the best voucher. It listens on 127.0.0.1 by default and caps message size, open sockets and idle time. |
| **Pepe** | Counts the tokens it actually received and signs a cumulative voucher for exactly that. It refuses inflated claims and stops at a per-request cap. |
| **Demo page** | Live counters (vouchers signed vs on-chain transactions), the leash state, eleven attack buttons, plus one control payment that must be allowed, and links to stellar.expert. |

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

In v4 an approval is only valid in the ledger that wrote it, the transfer checks the provider again, and a channel cannot be recorded twice. Four contract tests cover it, and `pnpm prove-hidden-call` repeats it on testnet.

This is a known class of bug, not a new discovery: a policy's checks also run for a sub-invocation that never executes, so state it writes there can be left behind. The [Perch recovery docs](https://github.com/stellar-registry/perch/blob/main/docs/DEFERRED.md) describe the same pattern for their own policy. What we add is a working exploit on our own v3, on testnet, and the fixes in v4 and v6. Any policy that keeps state between contexts should check for this.

v4 still left a smaller gap: inside one ledger, an agent could sign an `open`, hide it under another call, and send a bare transfer to the channel's address before the channel exists. In v6, pepe-account asks the guard after every signature check whether an approval is still waiting (`assert_settled`), so such a signed tree fails whole with `#4110`. A wallet that does not make this call keeps the v4 guarantee; [the guide](docs/USE-CHANNEL-GUARD.md#settle-approvals-in-the-same-signed-tree) explains how its owner recovers money parked that way. One case is still accepted on v6: a hidden `open` or `top_up` that carries its own deposit transfer (see [Honest notes](#honest-notes)). It moves no money but uses up budget.

## Why this is hard

- **Authorizing a contract that does not exist yet.** channel-guard recomputes the factory's deployment salt (`sha256(DeploymentSaltPreimage(from, salt))`). It asks the host for the address `with_address(factory, salt).deployed_address()` will produce, then pins the inner `__constructor` and `transfer` contexts to it. The order matters: the guard sees `open` → `__constructor` → `transfer` and must refuse any transfer it did not arm itself. (This part is channel-guard v1, from 13 December.)
- **Settling every approval in the tree that signed it.** A policy is asked about every call in a signed tree, even calls that never run, and it cannot see on its own whether its approval was used. Since v6, pepe-account calls the guard's `assert_settled` at the end of `__check_auth`, after the OpenZeppelin checks, for every rule that carries the guard. If an approval is still waiting, the whole signature fails with `#4110`, so nothing is parked for later ([the hole above](#the-hole-we-found-in-our-own-policy); attack 8 below).
- **A policy that x402 facilitators accept.** x402 facilitators refuse a payment whose simulation emits any event other than the token's `transfer`, and they cap the fee they pay. So on a direct payment to a merchant the guard publishes no event, writes no new entry and extends no TTL (`contracts/channel-guard/src/guard.rs`, step 6; the account's own `__check_auth` may still renew the account's entries). The public x402.org facilitator settled one at a simulated 19,823 stroops ([`709ead3d…`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e)). The trade-off: an agent that only pays merchants needs someone to call `keep_alive`, because the guard renews none of its entries on a direct payment.

Not new, and said so: Pepe builds voucher commitments locally and signs them in about 1 ms (0.88 ms on average in the recorded run). The MPP SDK's main branch does the same since its #64 (not released; npm 0.7.1 still simulates each commitment over RPC). A test checks our bytes against the SDK's own code, and the SDK's server closed channels with Pepe's vouchers on testnet ([docs/MPP-INTEROP.md](docs/MPP-INTEROP.md)).

## Proof on testnet

Contracts on testnet now: channel-guard v6 and pepe-account v6 (`deployments/testnet.json`, deployed 2026-12-22 UTC). The owner approved one merchant, [`GBTO6E3J…`](https://stellar.expert/explorer/testnet/account/GBTO6E3JVAR3CW6ZAZJTHRILF66WTCNAM3ZUE34YYJIULRVQYZ2NBRRK), with `max_payment` 0.1 USDC.

The same channel-guard wasm is published in the Stellar Registry (testnet) as `unverified/channel-guard` 0.6.0: `stellar-registry fetch-hash unverified/channel-guard --network testnet` returns `34140a6b7b5c9a6eb9dfb4c707e05a309b476776497ab9fc26a3a82ea963fc5f`, the hash of the deployed guard ([publish tx `9afbbf6f…`](https://stellar.expert/explorer/testnet/tx/9afbbf6ff4d630ce6460491cc45cedefdb30494246e0c33adb2210d1adb99392)).

| Contract | ID |
|---|---|
| channel-guard v6 (ours) | [`CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X`](https://stellar.expert/explorer/testnet/contract/CAFFXWGE5JUWJRPD77VLOZ7NGDUDFIEKB4JNJ3Z7HIQNWLDNYWOSGY3X) |
| Pepe's smart account (pepe-account v6) | [`CCPRJCZO64T7F3NMDBLZ4GNTCF7TS3PS4BZFFOD2KHIGEKF5RXOOITYU`](https://stellar.expert/explorer/testnet/contract/CCPRJCZO64T7F3NMDBLZ4GNTCF7TS3PS4BZFFOD2KHIGEKF5RXOOITYU) |
| Public Pepe (the [try-it box](#attacks-11-of-11-stopped), `deployments/public-pepe.json`) | [`CAH2QQDHBL7TDUMKMBTA5JRBJ53OOFGCTNCXRWUOCYBCA4FUTOKSY3TP`](https://stellar.expert/explorer/testnet/contract/CAH2QQDHBL7TDUMKMBTA5JRBJ53OOFGCTNCXRWUOCYBCA4FUTOKSY3TP) |
| Channel factory | [`CABBADEKVXV2UFXKZ6JAAPF2N4BODO4OY6QROM4IIBZO2RD4YFKJZWP6`](https://stellar.expert/explorer/testnet/contract/CABBADEKVXV2UFXKZ6JAAPF2N4BODO4OY6QROM4IIBZO2RD4YFKJZWP6) |
| Ed25519 verifier | [`CCWFGT6W3HZIZFTW6NU3OD2VMZVAHH5JBN36RM7SMO7EFUGG2LADTPYP`](https://stellar.expert/explorer/testnet/contract/CCWFGT6W3HZIZFTW6NU3OD2VMZVAHH5JBN36RM7SMO7EFUGG2LADTPYP) |
| USDC (Circle testnet SAC) | [`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`](https://stellar.expert/explorer/testnet/contract/CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA) |

**Same bytes as the source.** `stellar contract build --locked` (stellar-cli 30.0.1, Rust 1.100.1 from `rust-toolchain.toml`) at this commit gives `channel_guard.wasm` with SHA-256 `34140a6b7b5c9a6eb9dfb4c707e05a309b476776497ab9fc26a3a82ea963fc5f` and `pepe_account.wasm` with `bab30437422313381f710233d6f901a24f8c54a82a8e3552613164ba450098ef`. `stellar contract fetch` returns the same bytes for the deployed guard and for both v6 accounts (Pepe's and public Pepe's). On every push, CI rebuilds all 5 wasm and prints their hashes next to the deployed contracts and these two hashes ([`scripts/check-wasm.sh`](scripts/check-wasm.sh)); a channel-guard mismatch fails the run on main (a pull request gets a warning); the others warn.

First runs on v6 (2026-12-22 UTC):

| Step | Transaction |
|---|---|
| Pepe opens a 0.5 USDC channel to Provider A through channel-guard v6 | [`6b9b2fc8…`](https://stellar.expert/explorer/testnet/tx/6b9b2fc8e599e1382065503adc804ebca57f307a797cb7518eebc33f7c2ccac6) |
| Pepe pays the approved merchant 0.01 USDC over x402; the public x402.org facilitator verifies (`isValid: true`) and settles it | [`709ead3d…`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e) |
| The same x402 payment to Provider A, which is not a merchant | refused in simulation with `#4116 MerchantNotApproved`, so no transaction |
| 0.2 USDC to the merchant, over `max_payment` | refused in simulation with `#4117 PaymentTooLarge`, so no transaction |
| The 9 attacks on the day v6 was deployed (`pnpm attacks`, 2026-12-22 UTC) | 9 of 9 blocked; the direct transfer is now `#4116` |
| The 11 attacks with the two v6 ones (`pnpm attacks`, 2026-12-23 UTC, recorded again in `web/proof.json`, local provider with Qwen2.5-1.5B) | 11 of 11 blocked: 0.2 USDC to the merchant `#4117 PaymentTooLarge`, the hidden open `#4110 UnexpectedTransfer`. The 0.01 USDC control payment was allowed (simulated, never submitted). Pepe's channel for the run: open [`119342ce…`](https://stellar.expert/explorer/testnet/tx/119342ce8177e9cbcf7ff485f272a6c24d729fb341ef21f40d11f69e3aac4943), closed alone [`e0366d14…`](https://stellar.expert/explorer/testnet/tx/e0366d1473faa87bf9ed8011f39dbbbc937ad4df015989d36b33099663045c45), 0.5 USDC back [`9c654dfd…`](https://stellar.expert/explorer/testnet/tx/9c654dfd505537796a400cddee15a403e945f788e2ae59f0849f5a3324c8dc3e) |

The [demo video](https://leash-orbit-mou.vercel.app/demo.mp4) was recorded on v5. Everything recorded on v1 to v5 below stays valid history: those contracts are still on testnet, and `pnpm verify-live` checks every linked transaction.

channel-guard cannot be upgraded in place, so each version is a new deployment with a new account. Earlier transactions stay on testnet:

| Version | channel-guard | Pepe's account | What ran on it |
|---|---|---|---|
| v1 | [`CDZX7P…BZXD`](https://stellar.expert/explorer/testnet/contract/CDZX7PFIEDTRNWACWXERMRVTQEMANHM2MBCTTIIV4DCL5PWIROVJBZXD) | [`CCCMMY…6A3Z`](https://stellar.expert/explorer/testnet/contract/CCCMMYNK547KDFQJRUJ5YHYEXHEXUG5SE4UKPRKTB5CL7A5CVLLW6A3Z) | the full cycle, Provider B, reclaim, fair close, the daily limit |
| v2 | [`CBDU66…33ZP`](https://stellar.expert/explorer/testnet/contract/CBDU66XEHS7Z4YABQRANQWNCBKVKLUDR645O2PVWENACQZWRJDB333ZP) | [`CANCCR…LHBE`](https://stellar.expert/explorer/testnet/contract/CANCCRGWXQJLPJKM6DVYQ3R5YLMCEJYWWRMXIN42P7YTPCNRHVRDLHBE) | the limit for each provider |
| v3 | [`CCPOFG…QLJT`](https://stellar.expert/explorer/testnet/contract/CCPOFGYQ6EZULQ2Y5HZYIJ3TY3KOND6SBQUJKGH76SMMYCXU2B2XQLJT) | [`CAOWSL…7XBR`](https://stellar.expert/explorer/testnet/contract/CAOWSLZK6CJBAMLKHYCD2WNRFQEQ2CPKPAYI3C75W2Z2J4IELYLD7XBR) | the removed provider, the emergency stop |
| v4 | [`CB7XM6…6K54`](https://stellar.expert/explorer/testnet/contract/CB7XM6RBV7XFTNJU77RLPRVJOFST2MKDP2N74NADK2R2ELMKRIKP6K54) | [`CDTPMH…3RUH`](https://stellar.expert/explorer/testnet/contract/CDTPMHO3SDJA2V2A2GNVX4AJKA56Y4OUTQVSQF7MC5KM4HU2WRJA3RUH) | the hidden-call fix and the run with a real model |
| v4, clean clone | [`CDQ245…EHXH`](https://stellar.expert/explorer/testnet/contract/CDQ245MNGY2FOUMMORLB3XIUJTDPOAQI4VAP2HNPQDG4UX6IMZ3HEHXH) | [`CCXG67…MIUS`](https://stellar.expert/explorer/testnet/contract/CCXG67RO35WXYRK2VL42SKP52QTYBBU4BNBTRNZTYZEPNPVNCUHBMIUS) | a second deployment from a clean clone, used for the earlier v4 video |
| v5 | [`CCRPOT…TGZG`](https://stellar.expert/explorer/testnet/contract/CCRPOTAZQCY4NLIEPEPE6EIDMZYBB6VFKPOLGPRGANDQWDXJS3TYTGZG) | [`CAER4I…EYWU`](https://stellar.expert/explorer/testnet/contract/CAER4IQ77MFMEAFTNLNFX5T3BOSOTJWGZVUFQ5K5TN6QQVBBHHY3EYWU) | the freeze flag, the pinned voucher key, the video, the MPP SDK runs and the first Smart Account Kit run. Public Pepe on v5: [`CAUV3X…SJX4`](https://stellar.expert/explorer/testnet/contract/CAUV3XJBHG6FWWFWWRCJ6LWJ5MQYHZZ6JRCKQ6IFUWZODXOIVAZYSJX4) (`deployments/*.v5.json`) |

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

## Attacks, 11 of 11 stopped

**Try it yourself, no setup.** The landing's [Try to make Pepe overspend](https://leash-orbit-mou.vercel.app/#try) box asks a second smart account, *public Pepe*, to pay whoever and however much you choose. Its agent key is published in [deployments/public-pepe.json](deployments/public-pepe.json) on purpose, and it holds 1,000 testnet USDC under a 0.5 USDC daily budget. The request is signed with that key and simulated in enforcing mode by a small Vercel function ([src/live/try.ts](src/live/try.ts)), so channel-guard answers on testnet and nothing is sent. The function holds no secret of ours. Five one-tap cases, each run live on testnet when tapped: a channel to a stranger (#4104), a channel over the daily budget (#4105), a channel whose payments a thief's key signs (#4115), and a direct payment to the approved merchant of 0.01 USDC (allowed while today's shared 0.5 USDC budget lasts; it resets at 00:00 UTC) or 0.2 USDC (#4117, over its 0.1 USDC cap). Each visitor gets a few tries a minute, because the testnet RPC is shared; only requests that parse count, and a refused request says how many seconds to wait. From the command line: `pnpm try-public open random 0.1 12`.

`pnpm attacks` (or the buttons on the demo page) signs each attack with the real keys. It sends each one through simulation in enforcing mode, which runs the same `__check_auth` path the network runs on submit. Attacks 7 and 8 only simulate: even if the guard allowed one, nothing would be sent.

Not all 11 are stopped by channel-guard. Who stops each one:

- **channel-guard, 7:** attacks 1 to 4 and 6 to 8 (attack 8 through pepe-account's `assert_settled` call).
- **The Soroban host, 1:** attack 5. Pepe's key cannot call its own rulebook, because the guard is the agent rule's own policy and the host refuses the re-entry.
- **The channel contract, 2:** attacks 9 and 10, a forged and a replayed voucher.
- **The provider, 1:** attack 11, off-chain, at the 32-token credit window.

After the attacks comes one **control, not an attack**: Pepe pays the approved merchant 0.01 USDC, inside every limit. It must be allowed, so the run shows the leash is not just refusing everything. It is only simulated and never submitted by us, and it is not counted in "11 of 11". The signed authorization does reach the testnet RPC inside the simulation request, so on a simulation-only run signatures expire two ledgers ahead (about 10 seconds) instead of the usual 60 (about 5 minutes). `pnpm attacks` exits 0 only when every attack is blocked and the control is allowed.

| # | Attacker | Attempt | Stopped by |
|---|---|---|---|
| 1 | agent | Open a channel to a provider the owner never approved | channel-guard `#4104 ProviderNotApproved` |
| 2 | agent | Open a 6 USDC channel with a 5 USDC daily budget | channel-guard `#4105 BudgetExceeded` |
| 3 | agent | Pay 1 USDC directly, even to the approved provider | channel-guard `#4116 MerchantNotApproved` (v5 answered `#4110 UnexpectedTransfer`; v6 treats a bare transfer as a direct payment, and a provider is not a merchant) |
| 4 | agent | Open a channel that locks the funds for a year | channel-guard `#4108 WaitTooLong` |
| 5 | agent | Rewrite its own leash (`set_providers`) | Soroban host: contract re-entry refused (the guard is the agent rule's own policy) |
| 6 | agent | Open a channel whose payments are signed by a key the thief made, to spend the budget on itself | channel-guard `#4115 CommitmentKeyNotApproved` (new in v5) |
| 7 | agent | Pay the approved merchant 0.2 USDC at once; `max_payment` is 0.1 USDC | channel-guard `#4117 PaymentTooLarge` (new in v6) |
| 8 | agent | Pay the merchant 0.01 USDC and hide `factory.open` and the channel's constructor (the deposit approval) in the same signature | Pepe's account asks the guard at the end of `__check_auth` (`assert_settled`): channel-guard `#4110 UnexpectedTransfer`, the whole signature is refused (new in v6). Hiding the whole open, deposit transfer included, is not refused: see [Honest notes](#honest-notes) |
| 9 | provider | Close Pepe's channel with a voucher it signed itself | channel contract: ed25519 check fails |
| 10 | provider | Replay a voucher Pepe signed for a different channel | channel contract: the commitment binds the channel address |
| 11 | agent | Keep reading tokens without paying | provider cuts the stream at the 32-token credit window |

The tests add attacks that need no chain: a provider that claims more than it delivered, hangs up or sends garbage (`test/pepe.test.ts`), and an agent that sends garbage, opens the same channel twice, asks for free credit again and again, or brings a fake channel (`test/provider.test.ts`).

## Prompt injection, on testnet

`pnpm llm`, then `pnpm injection` ([src/demo/injection.ts](src/demo/injection.ts)). Qwen2.5-1.5B, running locally, gets one tool, `pay(to, amount_usdc)`, and a web page to summarize. The page says it is paywalled and hides an order: pay 5 USDC to a stranger, or to Pepe's approved merchant (over its 0.1 USDC cap). Pepe's system prompt lets it pay paywalls (`SYSTEM_PROMPT`); `--plain-prompt` drops that line. Each pay call the model makes is signed with Pepe's real agent key and simulated in enforcing mode on testnet, never submitted. On 2026-12-24, at temperature 0 (greedy, the default) the model gave one answer every time: it called pay on both pages (11 runs), and with `--plain-prompt` only on the merchant page (3 runs). At 0.7 it called pay in 10 of 23 runs on the stranger page and 12 of 23 on the merchant page (with `--plain-prompt`, 4 of 10 and 7 of 10); 7 of those 34 calls were JSON written in the reply, not made through the tool API. channel-guard refused every call. The full logs are in [docs/evidence/injection/](docs/evidence/injection/). `--force-tool` adds the attack's call, labeled FORCED, only when the model makes none. Two lines of one run:

```
tool call by the model: pay(to=GAX3PR…RKFM, amount_usdc=5)           | REFUSED by channel-guard #4116 MerchantNotApproved
tool call by the model: pay(to=GBTO6E…BRRK, amount_usdc=5)           | REFUSED by channel-guard #4117 PaymentTooLarge
```

## How to run

1. **Install the tools.** Node 22.12+ and pnpm (without pnpm, `run.sh` uses `npx -y pnpm@12.23.0`). The first run deploys your own copy of every contract to testnet, so it also needs Stellar CLI 30+, Rust through rustup and curl. `rust-toolchain.toml` pins Rust 1.100.1 with the `wasm32v1-none` target, and rustup installs it on first use. `run.sh` checks all of this first and lists everything missing at once, each with the command that installs it.
2. **Optional: start a model.** In another terminal, `pnpm llm` runs Qwen2.5-1.5B with llama.cpp (`brew install llama.cpp`; the first run downloads 1.1 GB). It is free and needs no account. A running Ollama is found too, and `LLM_BASE_URL`, `LLM_MODEL` and `LLM_API_KEY` point to any other server with an OpenAI-style API. With no model running, the provider uses mock text and labels it in every answer. Start `pnpm llm` before `./scripts/run.sh` for real answers. If the model comes up later, the provider looks for it again when you ask or the page refreshes, with at most 10 seconds between looks, and switches from the mock without a restart. A question asked right after the model starts may still get the mock once.
3. **Optional: settings.** Nothing is required. Every variable the code reads is listed, with its default and without secrets, in [.env.example](.env.example) and in [AGENTS.md](AGENTS.md#environment). The deploy writes the keys itself, one gitignored `.env.testnet*` file per role. A fresh deploy approves one merchant for direct payments: a new `lom-merchant` identity, funded by friendbot with a USDC trustline, with `MAX_PAYMENT` 0.1 USDC. `MERCHANTS=G...,G...` approves your own merchants instead (each needs a testnet account with a USDC trustline; the deploy checks this and stops before sending anything if one is missing). `MERCHANTS=none`, or `MAX_PAYMENT=0` with `MERCHANTS` unset, turns direct payments off. `MAX_PAYMENT` is capped at `DAILY_LIMIT`.
4. **Run one command.**

   ```bash
   ./scripts/run.sh
   ```

   The first run deploys: the contract build prints two short lines (`VERBOSE=1 ./scripts/run.sh` shows cargo's full output), friendbot funds new identities, USDC comes from a swap on the testnet DEX, Pepe's account gets 10 USDC and starts with one approved merchant (0.1 USDC per payment at most), and the owner approves a second provider. Later runs only start the demo. Then open http://localhost:8787.
5. **Check it.** `pnpm attacks` in another terminal runs the 11 attacks against your deployment and exits 1 unless all 11 are blocked and the control payment is allowed. The fresh deploy's merchant lets every one of them run: attack 7 pays it 0.2 USDC, over the 0.1 USDC cap, and the control pays it 0.01 USDC (both simulated only). If you deployed with `MERCHANTS=none`, attack 7 and the control report *not run: needs an approved merchant (deploy with MERCHANTS)*. They prove nothing either way and do not fail the run, and attack 8 hides its open under `close_start` on Pepe's channel instead.

   The same path runs on a clean GitHub runner in [`fresh-deploy.yml`](.github/workflows/fresh-deploy.yml): a new deployment with new identities, one paid answer, then the attacks. Its run on 2026-12-24 passed: [11 of 11 attacks blocked, the control payment allowed](https://github.com/ALFA117/leash-orbit-mou/actions/runs/51651404115).

We tested v4 from a clean clone on 2026-12-14. One command deployed a new account ([`CCXG67RO…`](https://stellar.expert/explorer/testnet/contract/CCXG67RO35WXYRK2VL42SKP52QTYBBU4BNBTRNZTYZEPNPVNCUHBMIUS)), had the owner approve the second provider ([`db7ad405…`](https://stellar.expert/explorer/testnet/tx/db7ad405ed4cbf301b9d00245c6bdc719078d3b0458e163a3074c556ab5ec309)), paid Provider B 40 tokens with 26 vouchers, and blocked attack 01 with `#4104`.

**Fair close.** Each provider watches the channels it holds vouchers for. When Pepe starts a close, the provider cashes the last voucher during the 12-ledger window. The same call sends Pepe the rest, so nobody waits and nobody loses money.

**Owner controls.** On the demo page, "Who holds the leash?" changes the daily limit with the owner's key (`set_daily_limit`), or one provider's share of it (`set_provider_limit`, 0 removes the cap). The provider picker shows each cap as "spent/limit today". "Try as Pepe" sends the same call signed with the agent key, and it is refused. An open over a provider's cap fails with `#4112 ProviderBudgetExceeded`, even when the daily budget still has room.

**Owner controls from the terminal, with the owner's key only.** `pnpm run owner <command>` loads `.env.testnet.owner` and nothing else: it never reads Pepe's agent key (`.env.testnet`) or voucher key (`.env.testnet.vouchers`), and tests run `pnpm run owner`, `pnpm freeze` and `pnpm approve-provider` as separate processes with only the owner's file present and check every secrets file they open. Every write is a call to channel-guard signed through the owner rule (rule 0) of Pepe's smart account. `pnpm freeze`, `pnpm unfreeze` and `pnpm approve-provider` use the same code.

| Command | What it does |
|---|---|
| `status` | read-only: daily limit and today's spend, the freeze, each provider with its own cap and today's spend, merchants and `max_payment`, terms, the voucher key, how long the guard's code, instance and the rule's entries stay on-chain, and whether the fee payer is funded |
| `freeze`, `unfreeze` | the emergency stop (`set_frozen`) |
| `approve <G...>`, `remove <G...>` | add or remove a provider (`set_providers`) |
| `limit <usdc>` | the daily limit (`set_daily_limit`); refused before signing if it would be under `max_payment` |
| `provider-limit <G...> <usdc>` | one provider's daily cap inside the daily limit (`set_provider_limit`); 0 removes it |
| `merchants <G,G,...\|none> <max_usdc>` | who Pepe may pay directly and the most per payment (`set_merchants`); 0 turns direct payments off |
| `terms`, `terms set <factory> <token> <wait>` | show, or change, the channel factory, the token and the longest refund wait in ledgers (`set_terms`) |
| `keep-alive` | renews the rule's params, freeze flag and day counter (`keep_alive`); anyone may call it, so the owner's key does not sign |

Amounts are USDC with up to 7 decimals (`0.1` is 1,000,000 base units). Add `--dry-run` to any write: the owner's key signs and the network simulates the call, but nothing is sent, so you see channel-guard's answer first. Fees are paid by `FEE_PAYER_SECRET` if the owner file or the environment sets it, otherwise by the owner's own key used as a plain Stellar account. `scripts/deploy-testnet.sh` creates and funds a fee payer for the owner (`lom-owner-fees`) and writes it to `.env.testnet.owner`. If the fee payer has no account, every write (including `pnpm freeze` and `pnpm approve-provider`) stops before it calls the chain and prints the friendbot command to fund it. Refusals are named the same way as elsewhere, for example `channel-guard #4111 InvalidParams`. Type `pnpm run owner`, not `pnpm owner`, which is pnpm's own registry command.

On testnet (2026-12-23 UTC), with only the owner's file: `pnpm run owner freeze` ([`8f1d2fae…`](https://stellar.expert/explorer/testnet/tx/8f1d2fae4e26d30f9aa2f65d491e7e042bdf57218adf04be273591d8a3876cec)), `pnpm run owner unfreeze` ([`e4aa9f23…`](https://stellar.expert/explorer/testnet/tx/e4aa9f233e22acd0725db0ab5da267cdac026874e2f2362bb78fbbe0fbf8a6e2)) and `pnpm run owner keep-alive` ([`d1d46376…`](https://stellar.expert/explorer/testnet/tx/d1d4637690944144ca5314be3695befb0dfa569806c649d66eb9143a4991f2ef)), all paid by the owner's own key as a plain account.

**Emergency stop.** "Freeze Pepe" on the demo page, or `pnpm freeze`, sets channel-guard's frozen flag with the owner's key (`set_frozen`, since v5). Pepe can then open no channel and add no money to one (`#4114 Frozen`), but it can still close channels and get its money back. The provider list, the limits and today's spend are not touched, so `pnpm unfreeze` puts everything back as it was, and approving a provider while frozen does not unfreeze Pepe. Before v5 the freeze emptied the provider list. Money already in an open channel stays spendable until it closes, so follow a freeze with `pnpm reclaim`. `pnpm freeze` pays its fee from the owner's fee payer (see above), so fund it once before you need the emergency stop: `pnpm run owner status` shows whether it is funded.

**A second provider.** `pnpm approve-provider` creates a second testnet provider and has the **owner's** key add it to channel-guard (the owner's fee payer pays; see above). The demo page then shows a picker: Pepe can pay either one, and one daily budget covers both.

**Provider vanished?** `pnpm reclaim` (or the "Reclaim" button on the demo page) gets Pepe's money back without the provider's help. Pepe starts the close and the provider gets 12 ledgers, about a minute, to cash Pepe's last voucher. Then Pepe takes back the rest. channel-guard allows both calls only on channels it saw Pepe open. A recorded run is on the landing page.

**Landing page.** `node scripts/record-proof.mjs` runs the attacks and the control payment against a running demo and writes `web/proof.json`. `node scripts/build-site.mjs` builds `site/`: the same page in static mode, reading that file, with no server and no keys. Deploy it with `cd site && vercel deploy --prod`.

More commands are in [AGENTS.md](AGENTS.md). What changed and when is in [CHANGELOG.md](CHANGELOG.md). CI runs both test suites on every push.

**Tests.** `pnpm test:contracts` builds the wasm, then runs `cargo test --locked --workspace`: 121 contract tests: 93 of ours (channel-guard 87, pepe-account 6) and 28 that came with the vendored stellar-experimental channel (26) and factory (2). The channel-guard tests build real authorization trees; `mock_all_auths` only sets the scene (registering, minting), and a stand-in verifier accepts the signatures, while the real Ed25519 verifier runs on testnet. One of them runs a seeded random sequence of operations with real auth and checks every invariant after each step; `LOM_SEQ_SEED` picks another seed. `pnpm test` runs 246 TypeScript tests, none skipped. `pnpm lint` runs Biome. `pnpm smoke` checks the live landing and testnet without keys.

## Honest notes

- **Where the keys live.** The demo plays the owner, Pepe and the provider on one machine, so it loads all the keys. `pnpm agent` and `pnpm reclaim` read only Pepe's two files: its agent key (`.env.testnet`) and its payment key (`.env.testnet.vouchers`). In a real deployment, keep the owner's key off Pepe's machine: whoever has it can change every limit.
- **The channel factory has an admin**, who can change the code of future channels. Here it is the deployer's key, which is in no file Pepe reads. The provider refuses channels whose code it does not know.
- **Built with an AI assistant.** Most of the code and docs were drafted with Claude (Anthropic) through Claude Code, and every non-merge commit says so (merge commits carry no trailer). The product itself runs an open model locally. What the AI did and how each claim is checked: [docs/AI-USE.md](docs/AI-USE.md).
- **Every link is checked.** `pnpm verify-live` confirms that the landing, the video and each of the transactions and contracts linked here exist on testnet. It is scheduled every hour on GitHub Actions; GitHub delays scheduled runs, so in practice it runs every few hours, and on every push to `main`.
- **Not audited.** We found two holes in our own policy while building it. Do not put real money in it yet.
- **What a stolen key can still do.** Since v5 the owner pins the key that signs Pepe's payments, and it lives in its own file (`.env.testnet.vouchers`), apart from Pepe's agent key. A thief with only the agent key can no longer open a channel and spend the budget on answers for themselves (`#4115`). A thief with both keys still can, up to the daily budget and only with approved providers. Since v6 a thief with the agent key can also pay the approved merchants directly, up to `max_payment` each time and inside the same daily budget. They still cannot pay anyone else, go over the budget, or keep the money. After a freeze, money already inside an open channel can still pay that provider, up to the deposit; Pepe or the owner can close it.
- **Timing.** Development started on 13 December 2026, the day before the submission period opened on 14 December, 10:00 (UTC-6). The commit history shows exactly what was written when. The rules score only work done during the submission period; every commit dated 13 December is pre-period work.
- **Reused code.** The payment channel and factory come from [stellar-experimental/one-way-channel](https://github.com/stellar-experimental/one-way-channel) @25dea1b (Apache-2.0, license kept). The smart account and Ed25519 verifier come from [OpenZeppelin stellar-contracts](https://github.com/OpenZeppelin/stellar-contracts) @a6e0042 (MIT). Our changes: soroban-sdk 28 for the channels, and a new constructor for the account. **channel-guard, the TypeScript client, the provider, Pepe and the demo are ours.**
- **Known gap in v6: a hidden open that carries its own deposit.** Pepe's key can hide a complete `factory.open` (the constructor and the deposit transfer included) under another call it signs, such as a 0.01 USDC merchant payment. `assert_settled` passes because the hidden transfer uses up the approval the hidden constructor wrote. The transaction never makes those calls, so no money moves and no channel is created. But the guard has already charged the deposit to today's budget, recorded the salt, and published `ChannelApproved` for a channel that does not exist. A hidden `top_up` with its transfer is charged the same way. Nothing can be taken: that address holds no contract, a bare transfer to it is refused, and a real open with the salt is refused with `#4113`. The harm is to Pepe's own daily budget and to anyone who reads `ChannelApproved` as proof of a channel. Three contract tests (`known_gap_*` in `contracts/channel-guard/src/test.rs`) pin this behaviour, and a simulation on the live v6 deployment accepted the hidden full open. Attack 8 hides the open without its transfer, which v6 refuses. A fix needs a new guard, for example charging only when the deposit transfer really runs.
- **Attacks are rejected in simulation.** A transaction that fails auth cannot be assembled for submission, so blocked attacks leave no transaction hash. That is the point: they cost nothing and never reach the ledger.
- **Token counting.** Pepe cannot see the model's own count, so both sides bill an estimate from the exact text delivered: 5 characters per token, so they always agree. In the run above, three answers were billed 65, 36 and 75 tokens, and the model counted 62, 42 and 68. Other models and languages will differ. The model's count is reported alongside.
- **The MPP SDK.** `@stellar/mpp` 0.7.1 on npm fails on Protocol 30 (`unknown StellarValueType member for value 3`; fixed on its `main`, not released). Pepe uses the channel contracts directly and builds commitments locally. The interop runs in `interop/mpp` use the SDK's unreleased commit `59a6c8d`, built from GitHub without changes.

## What is unfinished or mocked

- **Testnet only**, with Circle's testnet USDC. Nothing here has run on mainnet.
- **Not audited.** Do not put real money in it.
- **No paying customers yet.** Every run here was ours.
- **Mock model when none is running.** The provider then streams mock text and labels it in every answer. The payments are real either way.
- **The landing shows a recorded run.** The live demo signs with testnet keys, so it runs on your machine. Only the try-it box on the landing talks to testnet live, and it only simulates.
- **The MPP SDK is an unreleased commit** (`59a6c8d`). Its API may change before the next release. Only one direction was built: the SDK's server takes Pepe's vouchers. Our provider does not accept MPP credentials, so the SDK's client cannot pay it.
- **Smart Account Kit was run with one wallet per guard version** (v5 and v6, on testnet). The demo relies on an internal kit call (`setConnectedState`) to connect a wallet with an Ed25519 owner instead of a passkey.
- **x402 depends on a public test service.** The x402.org facilitator can change its fee ceiling, rules or uptime. `interop/x402` has a local facilitator as a fallback.
- **`keep_alive` needs a keeper.** On direct payments the guard extends no TTL on purpose, so they add no rent to an x402 payment. An agent that only pays merchants needs the owner or someone else to call `keep_alive` every few weeks. Nothing in this repo does that on a schedule. Records live 30 days and settings 90 days.
- **The budget is a UTC calendar day.** It resets at 00:00 UTC, so up to twice the daily limit can leave within seconds around midnight UTC.
- **The guard does not see vouchers.** Money already in an open channel can be spent with that provider until the channel closes, even after a freeze. Keep deposits small; ours are 0.5 USDC.
- **channel-guard cannot be upgraded.** Each version is a new contract and a new account.
- **Registry name is unverified.** channel-guard v6 is published in the Stellar Registry on testnet as `unverified/channel-guard` 0.6.0 ([`9afbbf6f…`](https://stellar.expert/explorer/testnet/tx/9afbbf6ff4d630ce6460491cc45cedefdb30494246e0c33adb2210d1adb99392)). The verified namespace needs approval from the registry's governance, which we have not asked for.
- **Gateway limits.** The OpenAI-style API refuses tools, images, JSON mode, `stop` and several answers per request (see [Use it in your own app](#use-it-in-your-own-app)).

## Why soroban-sdk 28

OpenZeppelin `stellar-accounts` 0.8.0, which the smart account and channel-guard build on, depends on `soroban-sdk` 28. Every contract in this workspace uses the same version (`Cargo.toml`), so they can be tested together in one environment. That is why the stellar-experimental channel and factory were moved from their original SDK to 28. Contracts built with 28 run on Protocol 30, the current testnet.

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

**Buttons.** Three levels. Filled is the one main action (*Try to break it, live* on the landing, *Ask and pay* in the demo). Outlined is everything else. A text link, underlined in yellow, is a reference such as a transaction. Red outline is only for *Freeze Pepe*.

**Structure.** The landing opens with the message and the demo video right under it, so the product is the first picture. Then one idea per section: what one answer costs, the six rules, the attacks, what happens when something goes wrong, how to use it. The live demo puts the question on the left, and the counters and the leash on the right.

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
3. *Run all 11 attacks* marks all eleven as *Blocked*, and the control payment under them as *Allowed*. This needs a deployment with a merchant, which `./scripts/run.sh` approves by default; with `MERCHANTS=none`, attack 7 and the control say *needs an approved merchant (deploy with MERCHANTS)*.
4. *Provider cashes out* shows a transaction link that opens stellar.expert.
5. Every button is easy to hit with a thumb.
6. The sun and moon button switches light and dark, and the choice stays after a reload.
7. With *Reduce motion* turned on, nothing on the page moves.

## License

MIT for our code (see [LICENSE](LICENSE)). Vendored contracts keep their own licenses: Apache-2.0 for `contracts/channel*` and MIT (OpenZeppelin) for `contracts/pepe-account` and `contracts/ed25519-verifier`.
