# Design: the pieces, the stack and the look

What each piece does, the hidden-call hole in full, what already exists and how channel-guard works with it, why every contract uses soroban-sdk 28, and the design notes for the landing and the demo page. The README has the [short version](../README.md#design_notes) and the [diagram of one payment](../README.md#how-it-works).

## What we built

| Piece | What it does |
|---|---|
| **channel-guard** (new, ours) | A policy for OpenZeppelin smart accounts. Inside `__check_auth`, it reads the whole authorization tree of `factory.open(...)`. It predicts the channel address the factory will deploy and checks the provider, token, refund wait and daily budget, plus the owner's optional daily limit for that one provider. Then it allows exactly one USDC transfer, of exactly that amount, into exactly that channel. It keeps a record of each channel Pepe opened (provider, voucher key, salt and rule), so later `top_up`, `close_start` and `refund` calls on it work. Since v6 it also allows a plain USDC transfer to a merchant the owner approved, up to `max_payment` and inside the same daily budget; on such a payment the guard publishes no event and extends no TTL, so x402 facilitators accept it. Anything else is refused. |
| **Pepe's smart account** | OpenZeppelin `stellar-accounts` 0.8. Rule 0 belongs to the human owner (no limits). Rule 1 belongs to the agent key and has channel-guard attached. Since v6, after the OpenZeppelin checks, it calls the guard's `assert_settled` for every rule that carries the guard, so a signed tree that leaves an approved `open` or `top_up` unused fails whole (`#4110`) and nothing is parked for later. It refuses an agent key that is also an owner (`#4200 AgentIsOwner`). |
| **Payment channels** | stellar-experimental's one-way channel and factory, moved to soroban-sdk 28. |
| **Provider** | Streams LLM tokens over a WebSocket (an open model on your own machine, or any server with an OpenAI-style API). It requires a signed voucher for every batch, verifies it locally in about a millisecond with the same strict ed25519 rules the network uses, and stops at 32 unpaid tokens, counted for the channel and not for each request. It serves only channels that run the known contract code, and only after the client signs a fresh random number with the channel's voucher key, so a stranger who knows a channel's address gets nothing. It cashes out by closing the channel with the best voucher. It listens on 127.0.0.1 by default and caps message size, open sockets and idle time. |
| **Pepe** | Counts the tokens it actually received and signs a cumulative voucher for exactly that. It refuses inflated claims and stops at a per-request cap. After a crash Pepe cannot know what it received last. So it takes the provider's word, crash or not, for at most 32 unpaid tokens in the life of a channel (0.0032 USDC at the list price), then stops using that channel. |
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
2. wait, even until the owner had frozen Pepe (before v5, a freeze meant emptying the provider list with `set_providers`; v5 gave it its own flag);
3. use the saved approval to move the money.

The money could only reach a channel of a provider that was approved at the time, but it got past the freeze. We ran it on testnet with real keys:

| | Hidden call signed | Owner freezes | The thief moves 0.3 USDC |
|---|---|---|---|
| v3 | [`d6eabb87…`](https://stellar.expert/explorer/testnet/tx/d6eabb87f2139d49888742f9e21fc26a39ffb84fda643246b70722b458042515) | [`796e3ee9…`](https://stellar.expert/explorer/testnet/tx/796e3ee9d63363a3654ea3cd45ce2f50e1119dd727e4f2b2770209b01638aa6d) | **it worked**: [`87f84b9d…`](https://stellar.expert/explorer/testnet/tx/87f84b9d8bad220f5efb2cfd9d7492add5d32e0a15791da4d1ea7446b6bcde15) |
| v4 | [`19de43ac…`](https://stellar.expert/explorer/testnet/tx/19de43ac0160b94d05294db08f10257dc85c3853804715a6e276fd5e6774366a) | [`9337ac6e…`](https://stellar.expert/explorer/testnet/tx/9337ac6e44b71f753f7b2cd34978c42811b2b28e25251a89def7a128d999c487) | **refused**: `#4110 UnexpectedTransfer` |

In v4 an approval is only valid in the ledger that wrote it, the transfer checks the provider again, and a channel cannot be recorded twice. Four contract tests cover it, and `pnpm prove-hidden-call` repeats it on testnet. On v6 the attack stops one step earlier: the thief's signature itself is refused with `#4110` ([run on testnet on 2026-12-25](evidence/testing/live.md#with-the-merged-fixes)).

This is a known class of bug, not a new discovery: a policy's checks also run for a sub-invocation that never executes, so state it writes there can be left behind. The [Perch recovery docs](https://github.com/stellar-registry/perch/blob/main/docs/DEFERRED.md) describe the same pattern for their own policy. What we add is a working exploit on our own v3, on testnet, and the fixes in v4 and v6. Any policy that keeps state between contexts should check for this.

v4 still left a smaller gap: inside one ledger, an agent could sign an `open`, hide it under another call, and send a bare transfer to the channel's address before the channel exists. In v6, pepe-account asks the guard after every signature check whether an approval is still waiting (`assert_settled`), so such a signed tree fails whole with `#4110`. A wallet that does not make this call keeps the v4 guarantee; [the guide](USE-CHANNEL-GUARD.md#settle-approvals-in-the-same-signed-tree) explains how its owner recovers money parked that way. One case is still accepted on v6: a complete payment that is signed but never made (an `open` or `top_up` that carries its own deposit transfer, or a direct payment to an approved merchant; see [Honest notes](../README.md#honest-notes)). It moves no money but uses up budget.

## What already exists, in full

The long version of the README's [comparison](../README.md#what-already-exists-and-what-is-new).

**Why existing policies are not enough.** OpenZeppelin's [`spending_limit`](https://github.com/OpenZeppelin/stellar-contracts/blob/main/packages/accounts/src/policies/spending_limit.rs) caps how much leaves, not where it goes. Its [`recipient_guard`](https://github.com/OpenZeppelin/stellar-contracts/blob/main/packages/accounts/src/policies/recipient_guard.rs) (merged in #1008 and shipped in the [v0.9.0-rc.1](https://github.com/OpenZeppelin/stellar-contracts/releases/tag/v0.9.0-rc.1) pre-release of 4 December 2026; not yet in a stable release or on crates.io) allows transfers to a list of known addresses. A payment channel is a **new contract address every time**, created inside the same transaction that funds it. An allowlist of addresses cannot contain an address that does not exist yet. For direct payments, recipient_guard's own docs suggest it for an AI agent that pays with a token; channel-guard v6 merchants add a cap on each payment and one daily budget shared with the channels under the same policy.

channel-guard does not replace these. We ran it with each of them on testnet:

- **MPP.** We use the same channel contracts as MPP. The official MPP SDK, unmodified, served answers on a channel Pepe opened through channel-guard v5 and closed it on-chain, twice: open [`4f543596…`](https://stellar.expert/explorer/testnet/tx/4f543596d45420a2adbd9f8b3c4d33c6a0aa1e29501ac0672a4aa3bb1b41f2b4) and close [`df7a9efa…`](https://stellar.expert/explorer/testnet/tx/df7a9efa427f9d6094737ece2fcdeec67ad9d8f3f2e65e23b820c4fc3a26fb44), then open [`2e012125…`](https://stellar.expert/explorer/testnet/tx/2e012125dc7ac6e048635d0bc550bfef2722b6ae882f575e9922046690ac0a09) and close [`cf7bc350…`](https://stellar.expert/explorer/testnet/tx/cf7bc3506bae44e7f409c18571d6a281c9712642bda5562099abf3a4762bee6b). On 2026-12-25 it did the same on channel-guard v6: open [`890a0cb0…`](https://stellar.expert/explorer/testnet/tx/890a0cb04f8234e173d143f51ab4a8e25d0692000671b02b647f9a9737bec090), close [`a44a7fe9…`](https://stellar.expert/explorer/testnet/tx/a44a7fe9f6fb2efe4c9bc18a26efc26d432b52e65c09783f67b536614242bb83). The SDK used is an unreleased commit (`59a6c8d`), because the npm release cannot read Protocol 30 ledgers. Our provider now checks vouchers with the same strict ed25519 rules as the network and the SDK. Details: [docs/MPP-INTEROP.md](MPP-INTEROP.md).
- **x402.** On v6, Pepe's leashed smart account paid an approved merchant 0.01 USDC through the public x402.org facilitator, which verified and settled it: [`709ead3d…`](https://stellar.expert/explorer/testnet/tx/709ead3d0aa8609f074175ab61bd9b441bc85152fc69cbb3c7fafcbcd741a12e). The simulated fee was 19,823 stroops (resource fee 19,723 plus 100 for inclusion), under the 50,000-stroop default ceiling of the `@x402/stellar` facilitator (the public facilitator does not publish its own). The same payment to a provider, which is not a merchant, is refused with `#4116 MerchantNotApproved`, and 0.2 USDC, over the 0.1 USDC cap, with `#4117 PaymentTooLarge`. On a direct payment the guard publishes no event and extends no TTL, because x402 facilitators refuse payments that emit any event other than the token's `transfer`. Details: [interop/x402](../interop/x402/README.md).
- **Smart Account Kit.** channel-guard v6 was added with the ordinary `add_context_rule` to a wallet running the canonical OpenZeppelin `stellar-accounts` v0.8.0 wasm, deployed and signed with [Smart Account Kit](https://github.com/stellar/smart-account-kit) 0.11.1. The agent rule opened a guarded channel, paid an approved merchant 0.01 USDC directly, was refused a transfer to a stranger (#4116), a payment over `max_payment` (#4117) and a channel to a stranger (#4104), and got its channel money back. Run of 2026-12-23, 03:49–03:51 UTC; every hash is in [interop/sak/result-testnet.v6.json](../interop/sak/result-testnet.v6.json). The v5 run of 2026-12-22 is kept in [interop/sak/result-testnet.json](../interop/sak/result-testnet.json).

**The one other policy we know of that does this.** [Tollstream's provider-policy](https://github.com/CodingRangga22/tollstream/blob/7e9953fb08b45d217f3d071d8a1aab4d1341e7ad/contracts/provider-policy/src/lib.rs) (same hackathon, on testnet since 2026-12-21 01:19 UTC) also derives the address of a channel that does not exist yet and lets only that deposit through. Until 25 December this page said we knew of none; that was no longer true. channel-guard v1 was on testnet on 2026-12-14 04:42 UTC ([`CDZX7PFI…`](https://stellar.expert/explorer/testnet/contract/CDZX7PFIEDTRNWACWXERMRVTQEMANHM2MBCTTIIV4DCL5PWIROVJBZXD)). We read both at source level: Tollstream has a cap per channel, a rolling window for the total (OpenZeppelin's `spending_limit`, where ours restarts at 00:00 UTC) and agent rules created with an expiry, which we do not. channel-guard has a voucher key pinned by the owner, a cap on the refund wait, top-ups, direct payments to approved merchants, a freeze, and approvals that expire with their ledger. Tell us if we missed another.

Two more projects of this hackathon reach the same goal without a policy: their own contract predicts the address, opens the channel and funds it in one call. They are the smart wallet of [Leash](https://github.com/jerrybarry/leash/blob/29d951919e9e246ccd50d8a0b54e50d9c222ece8/contracts/leash-policy/src/lib.rs) (`open_session`, 21 December) and the vault of [Trickle](https://github.com/ElTanque81/trickle/blob/47bd10acb105cd054e4d2f91242c5aa67096ae29/contracts/trickle-vault/src/lib.rs) (`open_channel`, 14 December, about 11 hours after our first push). channel-guard is a policy, so it can be added to an OpenZeppelin smart account that already exists.

That core idea is channel-guard v1, from 13 December (Mexico City time); what we built on it during the period is listed in the README's [Before and during the submission period](../README.md#before-and-during-the-submission-period).

## Why soroban-sdk 28

OpenZeppelin `stellar-accounts` 0.8.0, which the smart account and channel-guard build on, depends on `soroban-sdk` 28. Every contract in this workspace uses the same version (`Cargo.toml`), so they can be tested together in one environment. That is why the stellar-experimental channel and factory were moved from their original SDK to 28. Contracts built with 28 run on Protocol 30, the current testnet.

### clippy and rustfmt on the vendored channel and factory

`contracts/channel/src/lib.rs` and `contracts/channel-factory/src/lib.rs` are byte for byte the files of [stellar-experimental/one-way-channel](https://github.com/stellar-experimental/one-way-channel) at `25dea1b`, and so are `contracts/channel/src/event.rs` and `contracts/channel/src/test.rs`. What differs: each `Cargo.toml` (`ed25519-dalek` comes from the workspace, and the workspace sets soroban-sdk 28; upstream pins 25), the wasm path the factory test imports (`contracts/channel-factory/src/test.rs` reads `../testdata/channel.wasm` instead of `../../target/wasm32v1-none/release/channel.wasm`), and a `LICENSE-APACHE` copy in each crate. We leave them as their authors wrote them, so the wasm we build is the one deployed on testnet (hashes in `contracts/testdata/README.md`). So the workspace-wide commands are not clean:

- `cargo clippy --locked --workspace --all-targets -- -D warnings` stops on these two crates: `too_many_arguments`, `let_and_return`, `wrong_self_convention` (`into_bytes(&self)`), `needless_borrows_for_generic_args` and `collapsible_if`, all in upstream code, and `deprecated`: the factory calls `deploy_v2`, which soroban-sdk 28 marks as deprecated.
- `cargo fmt --all -- --check` shows 50 diffs in the two crates. Upstream formats with `max_width = 200` (its `rustfmt.toml`); with `--config max_width=200` the check is clean.

CI holds our code to both, with warnings as errors: `cargo fmt -p channel-guard -p pepe-account -- --check` and `cargo clippy --locked -p channel-guard -p pepe-account --all-targets -- -D warnings` (`.github/workflows/ci.yml`).

## Design notes: logo, type, color and page structure

Redesigned on 2026-12-16 and 2026-12-17; on 2026-12-25 it gained the orbit background and the small motions below; on 2026-12-29 the hero, the background and the section layouts were done again. Tokens and rules: [design-system/leash-orbit-mou/MASTER.md](../design-system/leash-orbit-mou/MASTER.md). The first version was hard to read: black capitals, the same thick border on everything, five accent colors and floating coins. The green version fixed the reading but still looked generic and had a weak logo, so three directions were drawn side by side and the black and yellow one was chosen.

| Before | After (light) | After (dark) |
|---|---|---|
| ![before](design/v3-desktop-dark.png) | ![after, light](design/v8-desktop-light.png) | ![after, dark](design/v8-desktop-dark.png) |

The step in between (25 to 28 December): [light](design/v7-desktop-light.png), [dark](design/v7-desktop-dark.png). On a phone now: [dark](design/v8-phone-dark.png). The 2-minute video was recorded again on 29 December and shows the current design.

**Logo.** `web/logo.svg`. A planet with a ring and a small moon on a yellow square. The planet is the owner, the ring is the leash and the orbit, and the moon is Pepe going around inside it. It keeps its own colors on light and on dark, and reads at 16 px.

**Type.** Figtree for everything, extra bold for the main headline, JetBrains Mono only for code and transaction ids. Four sizes: display, title, heading and body (18 px, 17 px on phones). Nothing is smaller than 14 px, and no text is in capitals.

**Color.** Ink black and one yellow. Black does the work: text and the main button. Yellow is the brand: the logo, the highlight under "You set the limit", the step icons, the budget bar and the code highlights. On dark, the main button and the data turn yellow. Red means an error or a danger. States also carry an icon and a word.

**Buttons.** Three levels. Filled is the one main action (*Try to break it, live* on the landing, *Ask and pay* in the demo). Outlined is everything else. A text link, underlined in yellow, is a reference such as a transaction. Red outline is only for *Freeze Pepe*.

**Structure.** The landing opens with the message on the left, the scene on the right and the demo video right under them. Then one idea per section, each with a layout of its own: the taxi meter as a two-column dictionary, the problem as one large card and two small ones, one answer as a diagram, the attacks as a list. The header stays at the top and marks the section being read. The live demo puts the question on the left, and the counters and the leash on the right.

**Background.** The idea of the project as one 3D scene on one canvas (`web/orbit.js`, no library). The recipe, drawn at random from six, was a wireframe terrain. Here the terrain is the Stellar ledger. The planet above it is the owner's account, the yellow ring is the leash and the moon is Pepe. Each payment leaves a dot on the ring, and the ground stays still; only opening or closing a channel sends a drop down, and the ground ripples. That is "231 payments, 2 transactions" without words. In the live demo the same scene is calm and answers to real events: a dot for each voucher Pepe signs, a drop for each transaction. The two depths (scene and stars) move apart with the mouse and with the scroll. The lines fade out before they reach any text. On phones it has fewer lines and stars. It stops when it is off screen or the tab is hidden, and with *Reduce motion* it is one still picture. On screens of 1,240 px or more, a thin arc in the right margin shows Pepe advancing with the reading.

**Motion.** Only what carries meaning, in `web/micro.js`: the theme switch, the choices of the try box, the answer on its way, the sections menu on phones, the progress of *Run all attacks*, and the main button, which leans toward a mouse. The progress bar counts attacks tried, the words next to it say how many were blocked, and it never fills when a run is stopped early. *Freeze Pepe* has no motion, because an emergency has to be instant. With reduced motion nothing changes position by itself. The page works without these files.

**Light and dark.** The page follows the system setting until you use the switch, and then remembers your choice.
