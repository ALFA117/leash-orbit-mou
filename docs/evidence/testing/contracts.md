# Attacks on channel-guard and pepe-account

Run on 2026-12-25 on the v6 contracts, whose five wasm still match testnet byte for byte. The attacker is a thief who holds Pepe's agent key and signs anything. Everything here ran in the local Soroban test host; no transaction was sent. The limits listed in [SECURITY.md](../../../SECURITY.md) were known before and are not repeated.

The attacks took no money, passed no limit and reached nobody the owner had not approved. Two behaviours came out that the docs did not state: a thief can keep delaying a refund (row 11), and `AgentIsOwner` does not see one key used under two verifier contracts (row 19).

Files: `attacks` is [`test_attacks.rs`](../../../contracts/channel-guard/src/test_attacks.rs), `model` is [`test_model.rs`](../../../contracts/channel-guard/src/test_model.rs), `account` is [`pepe-account/src/test.rs`](../../../contracts/pepe-account/src/test.rs). Run one test with `cargo test --locked -p channel-guard <name>`.

| # | What we tried | What should happen | What happened | Where to check |
|---|---|---|---|---|
| 1 | 2,000 random steps (2 seeds): signed trees with calls dropped, repeated, swapped, redirected or moved to another rule, amounts such as 0, -1 and both ends of i128, two guarded rules with one agent key, owner changes and day changes in between | The real `__check_auth` and a separate model of the rules agree on accept or refuse, on the error code and on the counters | They agreed on every step. All 16 refusal codes the test expects came up, and 294 trees were accepted | `model:966` |
| 2 | The same test, longer: 50 seeds of 2,000 steps (100,000 steps) | Same | Same, no disagreement | `LOM_MODEL_SEED=7 LOM_MODEL_STEPS=2000 cargo test --locked -p channel-guard thief_with` (seeds 1 to 50) |
| 3 | Replay a signed payment, use it after it expires, or sign it for longer than the network allows | Refused | Refused; one payment, one charge | `attacks:95`, `attacks:115` |
| 4 | Sign payments before the freeze and use them after it | Refused | Refused | `attacks:141` |
| 5 | Ten signed payments of 2 USDC in one transaction, from the thief's own contract, which ignores errors (limit 5) | Two go through | Two went through, 4 USDC charged | `attacks:201` |
| 6 | Undo the call that charged the budget, then pay again with the same signature | No payment without its charge | One payment and one charge | `attacks:218` |
| 7 | Sign 24 calls to functions of the guard, the account and the factory with the agent key (`set_frozen`, `upgrade`, `add_signer`, `execute`, `set_wasm`...) | Refused | All refused with `#4109` | `attacks:240` |
| 8 | Call `guard.enforce`, the setters, `install`, `uninstall`, `batch_add_signer` and `upgrade` without the account's permission | Refused | All refused, nothing changed | `attacks:299`, `attacks:340`, `attacks:369` |
| 9 | Pick the owner's rule, a rule that does not exist, the wrong number of rules, or a mix | Refused, and nothing charged for the good call in a bad tree | Refused (`3002`, `3000`, `3014`, `#4116`), 0 charged | `attacks:388` |
| 10 | Use one approval twice, in another order, for another provider's channel (to get around its cap), for another amount, or with another channel's constructor | Refused | Refused (`#4110` or `#4116`) | `attacks:419`, `attacks:463` |
| 11 | Repeat `close_start` before each wait ends, also while frozen | The refund arrives after one wait | **It does not.** Each call restarts the wait. The refund was held for 180 ledgers, 18 times the wait, while frozen. No money was lost: after the owner removed the agent's rule, the refund went through | `attacks:688` |
| 12 | Look-alike token and factory, other token functions (`approve`, `burn`, `transfer_from`...), contract deployments | Refused | Refused (`#4109`, `#4107`, `#4102`) | `attacks:517` |
| 13 | A muxed (M...) address of an approved merchant, an amount of the wrong type, missing arguments | Refused | Refused (`#4102`) | `attacks:581` |
| 14 | Spend the limit at 23:59:59 UTC and look again at 00:00:00 | The window turns at exactly midnight, also for a provider's cap | It did | `attacks:610` |
| 15 | Let the freeze flag expire: 100 days with no renewal | Still frozen | Still frozen (`#4114`): the test host restores archived entries | `attacks:637` |
| 16 | Let the day counter expire inside one UTC day | Today's spend still counts | It counts, for the rule and for the provider | `attacks:657` |
| 17 | The last good value and the first bad value of every setting; install twice; settings on a rule with no guard | Accepted, then `#4111`; `#4101`; `#4100` | As expected | `attacks:737`, `attacks:769`, `attacks:793` |
| 18 | The owner and a second guarded agent sign one tree, in several orders | The account always asks the guard for `assert_settled` | It did, once per tree | `account:254` |
| 19 | Give the owner and the agent the same key under two verifier contracts | Refused with `#4200` | **Accepted.** Only keys of the same verifier are compared. This needs a mistake by the owner at deployment | `account:300` |
| 20 | Break the contracts on purpose: 124 small changes to `guard.rs` and pepe-account's `contract.rs` | The tests fail each time | 119 fail. The other 5 change no result (below) | next section |
| 21 | Rebuild the 5 wasm and compare them with testnet | Same bytes | Same bytes, all 5 | `stellar contract build --locked`, then `WASM_STRICT=all ./scripts/check-wasm.sh` |

## Mutation testing

A hand script changed one thing at a time in a scratch copy and ran the tests of both crates. The script is not in the repo. Each change below can be repeated by hand.

- **Before the new tests:** 70 of 124 changes were caught and 54 were not. Most of the 54 were hidden by a second check of the same rule (for example, the provider is checked at `open` and again at the deposit). Others had no test at all, such as `set_daily_limit`, `set_merchants` or `set_commitment_key` without `require_auth`.
- **After:** 119 of 124 are caught. The model test alone catches 20 that no other test does.

The 54 that the earlier tests missed:

- **enforce and open:** no `require_auth`; no signer check; any contract as factory; any factory function as `open`; no freeze, funder, provider or voucher key check; wait `>` to `>=`.
- **deposit, payment, constructor:** no `from` check; deposit to another channel; not armed; no amount check; amount `!=` to `>`; no `amount <= 0` check; no `max_payment == 0` check; armed twice; another channel's constructor.
- **top_up and channel calls:** no freeze check; no provider and key check; any function accepted.
- **budgets and approvals:** amount `<= 0` to `< 0`; no amount check; day `!=` to `<`; wrapping add (rule); wrapping add (provider); provider spend, provider limit and freeze flag shared by all rules; a second approval replaces the first.
- **owner functions:** no `require_auth` in `install`, `uninstall`, `set_commitment_key`, `set_merchants`, `set_daily_limit`; no `validate` in `install` and `set_providers`; no installed check in `install`, `uninstall`, `set_provider_limit`, `set_frozen`; negative provider limit; provider limit not extended.
- **validate:** `daily_limit <= 0` to `< 0`; list sizes `>` to `>=` (two); no provider count limit; `max_payment >` to `>=`.
- **pepe-account:** keys compared across verifiers; only the first rule looked at; stop at a repeated rule; no agent rule shortcut; no list of seen rules; `batch_add_signer` without `require_auth`.

The 5 still not caught, and why they change no result:

| Change | Why it is equivalent |
|---|---|
| `max_payment == 0` check removed | The amount is already above 0, so it is above a `max_payment` of 0 |
| Day counter reset on `<` instead of `!=` | Ledger time never goes back |
| Provider total added with wrapping | The rule's total is checked first and is never smaller than the provider's |
| Agent rule shortcut removed in `a_guarded_rule_signed` | The loop finds the guard in that rule's policies. If the owner removed it, that rule can leave nothing pending |
| List of seen rules removed | It only avoids reading a rule twice |

## Not covered

- The real network's archive and restore. Rows 15 and 16 use the test host's emulation.
- A transaction whose footprint leaves out the freeze flag. The host code refuses access outside the footprint, but we read this and did not run it.
- The OpenZeppelin library's own code and the factory admin's powers.
