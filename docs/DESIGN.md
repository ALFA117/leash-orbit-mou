# Design: the pieces, the stack and the look

What each piece does, the hidden-call hole in full, why every contract uses soroban-sdk 28, and the design notes for the landing and the demo page. The README has the [short version](../README.md#design_notes) and the [diagram of one payment](../README.md#how-it-works).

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

## The hidden-call hole, in full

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

v4 still left a smaller gap: inside one ledger, an agent could sign an `open`, hide it under another call, and send a bare transfer to the channel's address before the channel exists. In v6, pepe-account asks the guard after every signature check whether an approval is still waiting (`assert_settled`), so such a signed tree fails whole with `#4110`. A wallet that does not make this call keeps the v4 guarantee; [the guide](USE-CHANNEL-GUARD.md#settle-approvals-in-the-same-signed-tree) explains how its owner recovers money parked that way. One case is still accepted on v6: a hidden `open` or `top_up` that carries its own deposit transfer (see [Honest notes](../README.md#honest-notes)). It moves no money but uses up budget.

## Why soroban-sdk 28

OpenZeppelin `stellar-accounts` 0.8.0, which the smart account and channel-guard build on, depends on `soroban-sdk` 28. Every contract in this workspace uses the same version (`Cargo.toml`), so they can be tested together in one environment. That is why the stellar-experimental channel and factory were moved from their original SDK to 28. Contracts built with 28 run on Protocol 30, the current testnet.

## Design notes: logo, type, color and page structure

Redesigned on 2026-12-16 and again on 2026-12-17. The first version was hard to read: black capitals, the same thick border on everything, five accent colors and floating coins. The green version fixed the reading but still looked generic and had a weak logo, so three directions were drawn side by side and the black and yellow one was chosen.

| Before | After (light) | After (dark) |
|---|---|---|
| ![before](design/v3-desktop-dark.png) | ![after, light](design/v5-desktop-light.png) | ![after, dark](design/v5-desktop-dark.png) |

**Logo.** `web/logo.svg`. A planet with a ring and a small moon on a yellow square. The planet is the owner, the ring is the leash and the orbit, and the moon is Pepe going around inside it. It keeps its own colors on light and on dark, and reads at 16 px.

**Type.** Figtree for everything, extra bold for the main headline, JetBrains Mono only for code and transaction ids. Four sizes: display, title, heading and body (18 px, 17 px on phones). Nothing is smaller than 14 px, and no text is in capitals.

**Color.** Ink black and one yellow. Black does the work: text and the main button. Yellow is the brand: the logo, the highlight under "You set the limit", the step icons, the budget bar and the code highlights. On dark, the main button and the data turn yellow. Red means an error or a danger. States also carry an icon and a word.

**Buttons.** Three levels. Filled is the one main action (*Try to break it, live* on the landing, *Ask and pay* in the demo). Outlined is everything else. A text link, underlined in yellow, is a reference such as a transaction. Red outline is only for *Freeze Pepe*.

**Structure.** The landing opens with the message and the demo video right under it, so the product is the first picture. Then one idea per section: what one answer costs, the six rules, the attacks, what happens when something goes wrong, how to use it. The live demo puts the question on the left, and the counters and the leash on the right.

**Motion.** Only what carries meaning: a result fades in and a payment counter moves. All of it stops with reduced motion.

**Light and dark.** The page follows the system setting until you press the sun or moon button, and then remembers your choice.
