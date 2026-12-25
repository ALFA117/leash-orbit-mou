//! Targeted attacks by a thief who holds the agent key. The main attacks are in test.rs; these
//! are the ideas that were tried later: replays, batches, rollbacks, look-alikes, archived
//! entries, every owner function, and delays of the refund.
use std::vec::Vec as V;

use soroban_sdk::{
    auth::{
        Context, ContractContext, ContractExecutable, CreateContractHostFnContext,
        CreateContractWithConstructorHostFnContext,
    },
    testutils::{MockAuth, MockAuthInvoke, MuxedAddress as _},
    Error, MuxedAddress, Symbol,
};

use super::*;
use crate::{guard, GuardError};

const LEDGERS_PER_DAY: u32 = 17_280;

impl T {
    fn payment(&self, to: &Address, amount: i128) -> SorobanAuthorizedInvocation {
        let e = &self.e;
        call(
            &self.token.address,
            "transfer",
            &[
                sv(e, self.account.clone()),
                sv(e, to.clone()),
                sv(e, amount),
            ],
            &[],
        )
    }

    /// One signed entry of the agent, not installed.
    fn entry(&self, nonce: i64, inv: SorobanAuthorizedInvocation) -> SorobanAuthorizationEntry {
        let e = &self.e;
        let mut signers = Map::new(e);
        signers.set(self.agent.clone(), Bytes::from_array(e, &[9; 64]));
        let ids: V<u32> = (0..contexts(&inv)).map(|_| self.agent_rule).collect();
        let payload = AuthPayload {
            signers,
            context_rule_ids: Vec::from_slice(e, &ids),
        };
        SorobanAuthorizationEntry {
            credentials: SorobanCredentials::Address(SorobanAddressCredentials {
                address: (&self.account).into(),
                nonce,
                signature_expiration_ledger: e.ledger().sequence() + 100,
                signature: sv(e, payload),
            }),
            root_invocation: inv,
        }
    }

    /// The real `__check_auth` of the account on these calls, signed by the agent's key.
    /// `Err` carries the contract error.
    fn check(&self, rule_ids: &[u32], calls: &[Context]) -> Result<(), u32> {
        let e = &self.e;
        let mut signers = Map::new(e);
        signers.set(self.agent.clone(), Bytes::from_array(e, &[9; 64]));
        let payload = AuthPayload {
            signers,
            context_rule_ids: Vec::from_slice(e, rule_ids),
        };
        e.try_invoke_contract_check_auth::<Error>(
            &self.account,
            &BytesN::from_array(e, &[3; 32]),
            payload.into_val(e),
            &Vec::from_slice(e, calls),
        )
        .map_err(|err| match err {
            Ok(err) => err.get_code(),
            other => panic!("not a contract error: {other:?}"),
        })
    }

    fn ctx(&self, contract: &Address, name: &str, args: impl IntoVal<Env, Vec<Val>>) -> Context {
        Context::Contract(ContractContext {
            contract: contract.clone(),
            fn_name: Symbol::new(&self.e, name),
            args: args.into_val(&self.e),
        })
    }

    fn spent(&self) -> i128 {
        self.guard.spent_today(&self.agent_rule, &self.account)
    }
}

// ------------------------------------------------------------------ replay and expiry

/// The same signed payment works once: its nonce is used up.
#[test]
fn attack_replay_a_signed_payment() {
    let t = T::new();
    let signed = t.entry(77, t.payment(&t.merchant, USDC));
    t.e.set_auths(core::slice::from_ref(&signed));
    t.token.transfer(&t.account, &t.merchant, &USDC);
    for _ in 0..2 {
        t.next_ledger();
        t.e.set_auths(core::slice::from_ref(&signed));
        assert!(t
            .token
            .try_transfer(&t.account, &t.merchant, &USDC)
            .is_err());
    }
    assert_eq!(t.balance(&t.merchant), USDC);
    assert_eq!(t.spent(), USDC);
}

/// A payment signed ahead of time is worth nothing after its expiration ledger, and one signed
/// for later than the network allows is never accepted.
#[test]
fn attack_use_a_signature_outside_its_lifetime() {
    let t = T::new();
    let mut signed = t.entry(77, t.payment(&t.merchant, USDC));
    let now = t.e.ledger().sequence();
    t.e.ledger().set_sequence_number(now + 101);
    t.e.set_auths(core::slice::from_ref(&signed));
    assert!(t
        .token
        .try_transfer(&t.account, &t.merchant, &USDC)
        .is_err());

    let SorobanCredentials::Address(c) = &mut signed.credentials else {
        unreachable!()
    };
    c.signature_expiration_ledger = u32::MAX;
    t.e.set_auths(core::slice::from_ref(&signed));
    assert!(t
        .token
        .try_transfer(&t.account, &t.merchant, &USDC)
        .is_err());
    assert_eq!(t.balance(&t.merchant), 0);
    assert_eq!(t.spent(), 0);
}

/// Payments signed before the freeze are judged when they are used, not when they were signed.
#[test]
fn attack_stockpile_signed_payments_before_the_freeze() {
    let t = T::new();
    let stock: V<_> = (0..3)
        .map(|n| t.entry(500 + n, t.payment(&t.merchant, USDC)))
        .collect();
    t.owner_freezes(true);
    for signed in stock {
        t.e.set_auths(&[signed]);
        assert!(t
            .token
            .try_transfer(&t.account, &t.merchant, &USDC)
            .is_err());
    }
    assert_eq!(t.balance(&t.merchant), 0);
}

// ------------------------------------------------------------- batches and rollbacks

/// The thief's own contract: many payments in one transaction, and a payment that is undone.
#[contract]
struct ThiefContract;

#[contractimpl]
impl ThiefContract {
    /// Tries `n` payments and returns how many went through.
    pub fn batch(e: Env, token: Address, from: Address, to: Address, amount: i128, n: u32) -> u32 {
        let token = TokenClient::new(&e, &token);
        (0..n)
            .filter(|_| token.try_transfer(&from, &to, &amount).is_ok())
            .count() as u32
    }

    /// Pays, then fails, so that everything this call did is undone.
    pub fn pay_and_fail(e: Env, token: Address, from: Address, to: Address, amount: i128) {
        TokenClient::new(&e, &token).transfer(&from, &to, &amount);
        panic!("undo");
    }

    /// Calls `pay_and_fail` on `other` and carries on, then makes the same payment again.
    pub fn undo_then_pay(
        e: Env,
        other: Address,
        token: Address,
        from: Address,
        to: Address,
        amount: i128,
    ) -> bool {
        let undone = ThiefContractClient::new(&e, &other)
            .try_pay_and_fail(&token, &from, &to, &amount)
            .is_err();
        assert!(undone);
        TokenClient::new(&e, &token)
            .try_transfer(&from, &to, &amount)
            .is_ok()
    }
}

/// Ten signed payments in one transaction share one budget: 2 + 2 of 5 USDC fit, the others do
/// not, whatever the thief's contract does with the errors.
#[test]
fn attack_many_payments_in_one_transaction() {
    let t = T::new();
    let thief = ThiefContractClient::new(&t.e, &t.e.register(ThiefContract, ()));
    let entries: V<_> = (0..10)
        .map(|n| t.entry(900 + n, t.payment(&t.merchant, MAX_PAYMENT)))
        .collect();
    t.e.set_auths(&entries);
    let paid = thief.batch(&t.token.address, &t.account, &t.merchant, &MAX_PAYMENT, &10);
    assert_eq!(paid, 2);
    assert_eq!(t.balance(&t.merchant), 2 * MAX_PAYMENT);
    assert_eq!(t.spent(), 2 * MAX_PAYMENT);
}

/// The guard charges the budget inside the payment's call. If the thief undoes that call and
/// pays again with the same signature, the host checks the signature again and the budget is
/// charged for the payment that stays: never a payment without its charge.
#[test]
fn attack_undo_the_charge_and_keep_the_payment() {
    let t = T::new();
    let thief = ThiefContractClient::new(&t.e, &t.e.register(ThiefContract, ()));
    let other = t.e.register(ThiefContract, ());
    t.e.set_auths(&[t.entry(41, t.payment(&t.merchant, MAX_PAYMENT))]);
    let paid = thief.undo_then_pay(
        &other,
        &t.token.address,
        &t.account,
        &t.merchant,
        &MAX_PAYMENT,
    );
    assert!(paid);
    assert_eq!(t.balance(&t.merchant), MAX_PAYMENT);
    assert_eq!(t.spent(), MAX_PAYMENT);
}

// ------------------------------------------------------------------ owner functions

/// The agent's rule applies to any contract, so its key can sign any call. Every function of
/// the guard and of the account is refused (`UnknownChannel`), read-only ones included.
#[test]
fn attack_agent_signs_every_owner_function() {
    let t = T::new();
    let acc = t.account.clone();
    let (one, id) = (vec![&t.e, t.mallory.clone()], t.agent_rule);
    let g = &t.guard.address;
    let unknown = Err(GuardError::UnknownChannel as u32);
    let zero = BytesN::from_array(&t.e, &[0; 32]);
    let calls = [
        t.ctx(g, "set_frozen", (false, id, acc.clone())),
        t.ctx(g, "set_daily_limit", (i128::MAX, id, acc.clone())),
        t.ctx(g, "set_providers", (one.clone(), id, acc.clone())),
        t.ctx(g, "set_merchants", (one.clone(), 1i128, id, acc.clone())),
        t.ctx(g, "set_commitment_key", (zero.clone(), id, acc.clone())),
        t.ctx(
            g,
            "set_provider_limit",
            (t.provider.clone(), 0i128, id, acc.clone()),
        ),
        t.ctx(
            g,
            "set_terms",
            (
                t.mallory.clone(),
                t.token.address.clone(),
                1u32,
                id,
                acc.clone(),
            ),
        ),
        t.ctx(g, "install", (t.params.clone(), id, acc.clone())),
        t.ctx(g, "uninstall", (id, acc.clone())),
        t.ctx(g, "enforce", (id, acc.clone())),
        t.ctx(g, "assert_settled", (acc.clone(),)),
        t.ctx(g, "keep_alive", (acc.clone(), id)),
        t.ctx(&acc, "execute", (g.clone(), id)),
        t.ctx(&acc, "add_context_rule", (id,)),
        t.ctx(&acc, "update_context_rule_name", (id,)),
        t.ctx(&acc, "update_context_rule_valid_until", (id,)),
        t.ctx(&acc, "remove_context_rule", (0u32,)),
        t.ctx(&acc, "add_signer", (0u32, t.agent.clone())),
        t.ctx(&acc, "remove_signer", (0u32, 0u32)),
        t.ctx(
            &acc,
            "batch_add_signer",
            (0u32, vec![&t.e, t.agent.clone()]),
        ),
        t.ctx(&acc, "add_policy", (id, g.clone())),
        t.ctx(&acc, "remove_policy", (id, 0u32)),
        t.ctx(&acc, "upgrade", (zero, acc.clone())),
        t.ctx(&t.factory, "set_wasm", (id,)),
    ];
    for c in calls {
        assert_eq!(t.check(&[id], core::slice::from_ref(&c)), unknown, "{c:?}");
    }
}

/// The agent calls `guard.enforce` itself, with an honest payment as the forged context and
/// the owner as the forged signer. The guard asks the account, which refuses.
#[test]
fn attack_agent_calls_enforce_directly() {
    let t = T::new();
    let e = &t.e;
    let context = t.ctx(
        &t.token.address,
        "transfer",
        (t.account.clone(), t.merchant.clone(), USDC),
    );
    let rule = t.account_client.get_context_rule(&t.agent_rule);
    let signers = vec![e, t.owner.clone()];
    // Without a signature of the account, and with the agent's.
    e.set_auths(&[]);
    assert!(t
        .guard
        .try_enforce(&context, &signers, &rule, &t.account)
        .is_err());
    t.authorize(
        &t.agent,
        t.agent_rule,
        call(
            &t.guard.address,
            "enforce",
            &[
                sv(e, context.clone()),
                sv(e, signers.clone()),
                sv(e, rule.clone()),
                sv(e, t.account.clone()),
            ],
            &[],
        ),
    );
    assert!(t
        .guard
        .try_enforce(&context, &signers, &rule, &t.account)
        .is_err());
    assert_eq!(t.spent(), 0);
}

/// Nobody changes the guard without the account's authorization: every setter, `install` and
/// `uninstall` fail with no signature.
#[test]
fn attack_strangers_call_the_guards_setters() {
    let t = T::new();
    let (g, id, acc) = (&t.guard, &t.agent_rule, &t.account);
    let rule = t.account_client.get_context_rule(id);
    let one = vec![&t.e, t.mallory.clone()];
    t.e.set_auths(&[]);
    assert!(g.try_set_frozen(&true, id, acc).is_err());
    assert!(g.try_set_daily_limit(&(9 * USDC), id, acc).is_err());
    assert!(g.try_set_providers(&one, id, acc).is_err());
    assert!(g.try_set_merchants(&one, &1, id, acc).is_err());
    assert!(g
        .try_set_commitment_key(&BytesN::from_array(&t.e, &[1; 32]), id, acc)
        .is_err());
    assert!(g.try_set_provider_limit(&t.provider, &1, id, acc).is_err());
    assert!(g
        .try_set_terms(&t.factory, &t.token.address, &1, id, acc)
        .is_err());
    assert!(g.try_uninstall(&rule, acc).is_err());
    let mut fresh = rule.clone();
    fresh.id = 50;
    assert!(g.try_install(&t.params, &fresh, acc).is_err());
    assert_eq!(g.params(id, acc), t.params);
    assert!(!g.frozen(id, acc));
    assert_eq!(g.provider_limit(id, acc, &t.provider), None);
    assert!(g.try_params(&50, acc).is_err());
}

/// The account's own functions that Leash Orbit Mou wrote ask for its authorization.
#[test]
fn attack_strangers_call_the_accounts_functions() {
    let t = T::new();
    let hash = t.e.deployer().upload_contract_wasm(channel::WASM);
    let thief = Signer::External(t.verifier.clone(), Bytes::from_array(&t.e, &[66; 32]));
    t.e.set_auths(&[]);
    assert!(t
        .account_client
        .try_batch_add_signer(&0, &vec![&t.e, thief])
        .is_err());
    assert!(t.account_client.try_upgrade(&hash, &t.mallory).is_err());
    assert_eq!(t.account_client.get_context_rule(&0).signers.len(), 1);
    assert!(t.account_client.leash().is_some());
}

// ------------------------------------------------------------------ context rules

/// The signer picks the rule of each call. The agent's key gets nothing from the owner's rule,
/// a rule that does not exist, a wrong number of ids, or a mix of both rules.
#[test]
fn attack_pick_another_context_rule() {
    let t = T::new();
    let pay = t.ctx(
        &t.token.address,
        "transfer",
        (t.account.clone(), t.merchant.clone(), USDC),
    );
    let steal = t.ctx(
        &t.token.address,
        "transfer",
        (t.account.clone(), t.mallory.clone(), USDC),
    );
    let two = [pay.clone(), steal.clone()];
    let code = |e: SmartAccountError| Err(e as u32);
    use SmartAccountError::*;
    assert_eq!(t.check(&[0], &two[1..]), code(UnvalidatedContext));
    assert_eq!(t.check(&[99], &two[1..]), code(ContextRuleNotFound));
    assert_eq!(t.check(&[1, 0], &two), code(UnvalidatedContext));
    assert_eq!(t.check(&[1], &two), code(ContextRuleIdsLengthMismatch));
    assert_eq!(t.check(&[], &two), code(ContextRuleIdsLengthMismatch));
    assert_eq!(
        t.check(&[1, 1], &two),
        Err(GuardError::MerchantNotApproved as u32)
    );
    assert_eq!(t.spent(), 0); // the first payment of a refused tree is not charged
    assert_eq!(t.check(&[1], &[pay]), Ok(()));
}

/// One approval pays for one deposit: a second deposit in the same signed tree is refused, and
/// so is an open with its calls in another order.
#[test]
fn attack_reuse_or_reorder_an_approval_inside_one_tree() {
    let t = T::new();
    let salt = t.next_salt();
    let ch = t.guard.channel_address(&t.factory, &t.account, &salt);
    let open = t.ctx(
        &t.factory,
        "open",
        (
            salt,
            t.token.address.clone(),
            t.account.clone(),
            t.commitment_key.clone(),
            t.provider.clone(),
            USDC,
            10u32,
        ),
    );
    let ctor = t.ctx(&ch, "__constructor", ());
    let deposit = t.ctx(
        &t.token.address,
        "transfer",
        (t.account.clone(), ch.clone(), USDC),
    );
    let go = |calls: &[&Context]| {
        let calls: V<Context> = calls.iter().map(|c| (*c).clone()).collect();
        t.check(&std::vec![1; calls.len()], &calls)
    };
    let unexpected = Err(GuardError::UnexpectedTransfer as u32);
    let not_merchant = Err(GuardError::MerchantNotApproved as u32);
    assert_eq!(go(&[&open, &ctor, &deposit, &deposit]), not_merchant);
    assert_eq!(go(&[&open, &deposit, &ctor]), unexpected); // not armed yet
    assert_eq!(go(&[&ctor, &open, &deposit]), unexpected);
    assert_eq!(go(&[&deposit, &open, &ctor]), not_merchant);
    assert_eq!(go(&[&open, &ctor, &ctor, &deposit]), unexpected);
    assert_eq!(go(&[&open, &ctor]), unexpected); // left pending
    assert_eq!(t.spent(), 0);
    assert_eq!(go(&[&open, &ctor, &deposit]), Ok(()));
    assert_eq!(t.spent(), USDC);
}

/// An approval is for one channel and one amount. The thief announces a deposit into the
/// channel of one provider and sends it to another provider's (which would get around that
/// provider's cap), or sends less, or arms the approval with another channel's constructor.
#[test]
fn attack_use_an_approval_for_another_channel_or_amount() {
    let t = T::new();
    let second = Address::generate(&t.e);
    t.owner_sets(vec![&t.e, t.provider.clone(), second.clone()]);
    let a = t.open(USDC);
    let b = t.open_with(&t.token.address, &second, USDC, 10);
    t.owner_caps(&second, USDC); // the second provider's share is used up
    let top_up = |ch: &Address| t.ctx(ch, "top_up", (USDC,));
    let send = |to: &Address, amount: i128| {
        t.ctx(
            &t.token.address,
            "transfer",
            (t.account.clone(), to.clone(), amount),
        )
    };
    let go = |calls: &[Context]| t.check(&std::vec![1; calls.len()], calls);
    let err = |e: GuardError| Err(e as u32);
    use GuardError::*;
    let over_the_cap = go(&[top_up(&b), send(&b, USDC)]);
    assert_eq!(over_the_cap, err(ProviderBudgetExceeded));
    let redirected = go(&[top_up(&a), send(&b, USDC)]);
    assert_eq!(redirected, err(MerchantNotApproved));
    for amount in [USDC - 1, USDC + 1, 0, -USDC] {
        let r = go(&[top_up(&a), send(&a, amount)]);
        assert_eq!(r, err(UnexpectedTransfer), "{amount}");
    }

    let salt = t.next_salt();
    let new = t.guard.channel_address(&t.factory, &t.account, &salt);
    let open = t.ctx(
        &t.factory,
        "open",
        (
            salt,
            t.token.address.clone(),
            t.account.clone(),
            t.commitment_key.clone(),
            t.provider.clone(),
            USDC,
            10u32,
        ),
    );
    let ctor = |ch: &Address| t.ctx(ch, "__constructor", ());
    let r = go(&[open.clone(), ctor(&a), send(&new, USDC)]);
    assert_eq!(r, err(UnexpectedTransfer));
    assert_eq!(t.spent(), 2 * USDC);
    assert_eq!(go(&[open, ctor(&new), send(&new, USDC)]), Ok(()));
}

// ------------------------------------------------------------------ look-alikes

/// A token or factory that only looks like the real one, the real ones under a wrong function
/// name, and deploying a contract from the account.
#[test]
fn attack_look_alike_contracts_and_deployments() {
    let t = T::new();
    let e = &t.e;
    let admin = Address::generate(e);
    let fake_token = e.register_stellar_asset_contract_v2(admin).address();
    let wasm = e.deployer().upload_contract_wasm(channel::WASM);
    let fake_factory = e.register(channel_factory::WASM, (t.mallory.clone(), wasm.clone()));
    let open_args = |token: &Address| {
        (
            BytesN::from_array(e, &[1; 32]),
            token.clone(),
            t.account.clone(),
            t.commitment_key.clone(),
            t.provider.clone(),
            USDC,
            10u32,
        )
    };
    let pay = (t.account.clone(), t.merchant.clone(), USDC);
    let (token, factory) = (&t.token.address, &t.factory);
    let go = |c: Context| t.check(&[1], &[c]);
    let err = |e: GuardError| Err(e as u32);
    use GuardError::*;

    assert_eq!(
        go(t.ctx(&fake_token, "transfer", pay.clone())),
        err(UnknownChannel)
    );
    assert_eq!(
        go(t.ctx(&fake_factory, "open", open_args(token))),
        err(UnknownChannel)
    );
    assert_eq!(
        go(t.ctx(factory, "open", open_args(&fake_token))),
        err(WrongChannelTerms)
    );
    assert_eq!(go(t.ctx(token, "open", open_args(token))), err(NotAllowed));
    assert_eq!(
        go(t.ctx(factory, "transfer", pay.clone())),
        err(UnknownChannel)
    );
    for name in ["approve", "burn", "transfer_from", "Transfer", "mint"] {
        assert_eq!(go(t.ctx(token, name, pay.clone())), err(NotAllowed));
    }

    let salt = BytesN::from_array(e, &[1; 32]);
    let executable = ContractExecutable::Wasm(wasm);
    let plain = Context::CreateContractHostFn(CreateContractHostFnContext {
        executable: executable.clone(),
        salt: salt.clone(),
    });
    let with_args =
        Context::CreateContractWithCtorHostFn(CreateContractWithConstructorHostFnContext {
            executable,
            salt,
            constructor_args: vec![e],
        });
    assert_eq!(go(plain), err(NotAllowed));
    assert_eq!(go(with_args), err(NotAllowed));
}

/// Badly typed or missing arguments are refused, never read as something else: a muxed (M...)
/// address of an approved merchant, an amount of another type, too few arguments.
#[test]
fn attack_malformed_arguments() {
    let t = T::new();
    let e = &t.e;
    let muxed = MuxedAddress::generate(e);
    t.owner_sets_merchants(vec![e, muxed.address()], MAX_PAYMENT);
    let (token, from) = (&t.token.address, t.account.clone());
    let go = |c: Context| t.check(&[1], &[c]);
    let refused = Err(GuardError::NotAllowed as u32);
    let to = muxed.address();
    assert_eq!(
        go(t.ctx(token, "transfer", (from.clone(), to.clone(), USDC))),
        Ok(())
    );
    assert_eq!(
        go(t.ctx(token, "transfer", (from.clone(), muxed, USDC))),
        refused
    );
    assert_eq!(
        go(t.ctx(token, "transfer", (from.clone(), to.clone(), 1u64))),
        refused
    );
    assert_eq!(go(t.ctx(token, "transfer", (from, to))), refused);
    assert_eq!(go(t.ctx(&t.factory, "open", (1u32,))), refused);
}

// ------------------------------------------------------------------ time

/// The budget changes at exactly 00:00:00 UTC, for the rule and for the provider's share.
#[test]
fn the_budget_window_turns_at_exactly_midnight_utc() {
    let t = T::new();
    let midnight = (START_TS / guard::DAY + 1) * guard::DAY;
    t.e.ledger().set_timestamp(midnight - 1);
    t.owner_caps(&t.provider, 2 * USDC);
    let ch = t.open(2 * USDC);
    t.agent_transfer(&t.merchant, MAX_PAYMENT);
    t.agent_transfer(&t.merchant, USDC);
    assert!(!t.agent_try_transfer(&t.merchant, 1));
    let with = || {
        t.guard
            .provider_spent_today(&t.agent_rule, &t.account, &t.provider)
    };
    assert_eq!((t.spent(), with()), (LIMIT, 2 * USDC));

    t.e.ledger().set_timestamp(midnight);
    assert_eq!((t.spent(), with()), (0, 0));
    t.top_up(&ch, 2 * USDC);
    assert_eq!((t.spent(), with()), (2 * USDC, 2 * USDC));
    t.e.ledger().set_timestamp(midnight + guard::DAY - 1);
    assert_eq!((t.spent(), with()), (2 * USDC, 2 * USDC));
}

/// Nothing renews the guard's entries for 100 days, longer than any of them lives (freeze flag
/// and settings 90, day counter 30). The test host restores archived entries as the network does
/// since Protocol 23, and the freeze still holds: an archived flag does not read as "not frozen".
#[test]
fn an_archived_freeze_flag_still_freezes() {
    let t = T::new();
    t.owner_freezes(true);
    let days = 100;
    t.e.ledger()
        .set_sequence_number(1_000 + days * LEDGERS_PER_DAY);
    t.e.ledger()
        .set_timestamp(START_TS + u64::from(days) * guard::DAY);
    let pay = t.ctx(
        &t.token.address,
        "transfer",
        (t.account.clone(), t.merchant.clone(), USDC),
    );
    assert_eq!(t.check(&[1], &[pay]), Err(GuardError::Frozen as u32));
    assert!(t.guard.frozen(&t.agent_rule, &t.account));
}

/// If ledgers closed 40 times faster than expected, the day counter (30 days of ledgers) would
/// be archived inside one UTC day. It still counts: today's budget is not given twice.
#[test]
fn an_archived_day_counter_still_counts() {
    let t = T::new();
    t.owner_caps(&t.provider, 4 * USDC);
    let ch = t.open(4 * USDC);
    t.e.ledger()
        .set_sequence_number(1_000 + 40 * LEDGERS_PER_DAY);
    assert_eq!(t.spent(), 4 * USDC);
    let pay = t.ctx(
        &t.token.address,
        "transfer",
        (t.account.clone(), t.merchant.clone(), 2 * USDC),
    );
    assert_eq!(
        t.check(&[1], &[pay]),
        Err(GuardError::BudgetExceeded as u32)
    );
    let top_up = t.ctx(&ch, "top_up", (1i128,));
    assert_eq!(
        t.check(&[1], &[top_up]),
        Err(GuardError::ProviderBudgetExceeded as u32)
    );
}

// ------------------------------------------------------------------ delaying a refund

/// PINNED BEHAVIOUR (v6, deployed): the channel lets the funder call `close_start` again while
/// the wait runs, and each call starts the wait again. The guard always allows `close_start`,
/// also while frozen. So a thief with the agent key who repeats it keeps Pepe's own deposit from
/// coming back for as long as it goes on, and a freeze does not stop it. Nothing is lost: the
/// owner removes the agent's rule, and then the refund goes through after one more wait. The
/// provider can also end it at once: see the last test of this file.
#[test]
fn repeated_close_start_delays_the_refund_until_the_owner_removes_the_rule() {
    let t = T::new();
    let e = &t.e;
    let ch = t.open(4 * USDC); // waits 10 ledgers
    let c = channel::Client::new(e, &ch);
    let before = t.balance(&t.account);
    let forward = |n: u32| e.ledger().set_sequence_number(e.ledger().sequence() + n);
    let owner = |name: &str| t.authorize(&t.owner, 0, call(&ch, name, &[], &[]));

    owner("close_start");
    c.close_start();
    t.owner_freezes(true);
    // Almost 20 times the wait: the owner tries to refund every time and never can.
    for _ in 0..20 {
        forward(9);
        owner("refund");
        assert!(c.try_refund().is_err());
        assert!(t.agent_try_channel(&ch, "close_start"));
    }
    assert_eq!(t.balance(&ch), 4 * USDC);

    t.authorize(
        &t.owner,
        0,
        call(
            &t.account,
            "remove_context_rule",
            &[sv(e, t.agent_rule)],
            &[],
        ),
    );
    t.account_client.remove_context_rule(&t.agent_rule);
    assert!(!t.agent_try_channel(&ch, "close_start"));
    forward(10);
    owner("refund");
    c.refund();
    assert_eq!(t.balance(&t.account), before + 4 * USDC);
}

// ------------------------------------------- limits of the settings (from mutation testing)

impl T {
    fn addresses(&self, n: u32) -> Vec<Address> {
        Vec::from_iter(&self.e, (0..n).map(|_| Address::generate(&self.e)))
    }
}

/// The exact edges of every setting: the last good value is accepted, the next one refused.
#[test]
fn settings_are_accepted_up_to_their_exact_limits() {
    let t = T::new();
    t.e.mock_all_auths();
    let (g, id, acc) = (&t.guard, &t.agent_rule, &t.account);
    let invalid = || Err(Ok(GuardError::InvalidParams.into()));
    let full = guard::MAX_PROVIDERS;
    assert_eq!((full, guard::MAX_MERCHANTS), (20, 20));

    g.set_providers(&t.addresses(full), id, acc);
    let r = g.try_set_providers(&t.addresses(full + 1), id, acc);
    assert_eq!(r, invalid());
    g.set_merchants(&t.addresses(full), &LIMIT, id, acc); // max_payment equal to the limit
    let r = g.try_set_merchants(&t.addresses(full + 1), &1, id, acc);
    assert_eq!(r, invalid());

    // With direct payments off, a daily limit of 1 is good and 0 is not.
    g.set_merchants(&t.addresses(1), &0, id, acc);
    g.set_daily_limit(&1, id, acc);
    assert_eq!(g.try_set_daily_limit(&0, id, acc), invalid());
    assert_eq!(g.try_set_daily_limit(&-1, id, acc), invalid());

    let (token, factory) = (&t.token.address, &t.factory);
    g.set_terms(factory, token, &1, id, acc);
    assert_eq!(g.try_set_terms(factory, token, &0, id, acc), invalid());
    assert_eq!(g.try_set_terms(token, token, &1, id, acc), invalid());
    let r = g.try_set_provider_limit(&t.provider, &-1, id, acc);
    assert_eq!(r, invalid());
}

/// `install` checks its parameters, never replaces the ones a rule has, and `uninstall` and
/// the setters that do not write the parameters ask for an installed rule.
#[test]
fn install_and_uninstall_check_what_is_there() {
    let t = T::new();
    t.e.mock_all_auths();
    let (g, acc) = (&t.guard, &t.account);
    let rule = t.account_client.get_context_rule(&t.agent_rule);
    let r = g.try_install(&t.params, &rule, acc);
    assert_eq!(r, Err(Ok(GuardError::AlreadyInstalled.into())));

    let mut fresh = rule.clone();
    fresh.id = 50;
    let mut bad = t.params.clone();
    bad.daily_limit = 0;
    let r = g.try_install(&bad, &fresh, acc);
    assert_eq!(r, Err(Ok(GuardError::InvalidParams.into())));

    let missing = || Err(Ok(GuardError::NotInstalled.into()));
    assert_eq!(g.try_uninstall(&fresh, acc), missing());
    assert_eq!(g.try_set_frozen(&true, &50, acc), missing());
    let r = g.try_set_provider_limit(&t.provider, &1, &50, acc);
    assert_eq!(r, missing());
}

/// The freeze flag and a provider's cap live 90 days from the moment they are written.
#[test]
fn the_freeze_and_provider_limits_live_90_days() {
    let t = T::new();
    t.owner_caps(&t.provider, USDC);
    t.owner_freezes(true);
    let (acc, id) = (t.account.clone(), t.agent_rule);
    let cap = guard::Key::ProviderLimit(acc.clone(), id, t.provider.clone());
    assert_eq!(t.ttl(&cap), 90 * LEDGERS_PER_DAY);
    let frozen = guard::Key::Frozen(acc, id);
    assert_eq!(t.ttl(&frozen), 90 * LEDGERS_PER_DAY);
}

/// The owner moves Pepe to another token and another factory: both are stored, new payments and
/// opens use them, and the old token and factory stop working, also for a top-up of a channel
/// that is already open.
#[test]
fn set_terms_changes_the_token_and_the_factory() {
    let mut t = T::new();
    let ch = t.open(USDC);
    let old_token = t.token.address.clone();
    let sac =
        t.e.register_stellar_asset_contract_v2(Address::generate(&t.e));
    let token = sac.address();
    t.e.mock_all_auths();
    StellarAssetClient::new(&t.e, &token).mint(&t.account, &(10 * USDC));
    let wasm = t.e.deployer().upload_contract_wasm(channel::WASM);
    let factory =
        t.e.register(channel_factory::WASM, (Address::generate(&t.e), wasm));

    t.owner_sets_terms(&factory, &token, MAX_WAIT);
    let p = t.guard.params(&t.agent_rule, &t.account);
    assert_eq!((&p.token, &p.factory), (&token, &factory));

    let transfer = |token: &Address, to: &Address| {
        t.ctx(token, "transfer", (t.account.clone(), to.clone(), USDC))
    };
    let rule = t.agent_rule;
    let refused = Err(GuardError::UnknownChannel as u32);
    assert_eq!(
        t.check(&[rule], &[transfer(&old_token, &t.merchant)]),
        refused
    );
    let top_up = t.ctx(&ch, "top_up", (USDC,));
    let deposit = transfer(&old_token, &ch);
    assert_eq!(t.check(&[rule, rule], &[top_up, deposit]), refused);
    let (to, key) = (t.provider.clone(), t.commitment_key.clone());
    let r = t.try_open_by(&t.agent, rule, &token, &to, USDC, 10, &key);
    assert_eq!(r, Err(())); // t.factory is still the old one

    t.factory = factory;
    let r = t.try_open_by(&t.agent, rule, &old_token, &to, USDC, 10, &key);
    assert_eq!(r, Err(()));
    t.token = TokenClient::new(&t.e, &token);
    t.agent_transfer(&t.merchant, USDC);
    let new_channel = t.open(USDC);
    assert_eq!(t.balance(&t.merchant), USDC);
    assert_eq!(t.balance(&new_channel), USDC);
}

/// PINNED BEHAVIOUR (v6, deployed): the agent key alone opens a full-budget channel every day,
/// and repeating `close_start` holds all of them at once, so the money held adds up to more than
/// one daily limit. A freeze stops new channels and frees none. The provider can free each one
/// at once, with the agent's rule still there: it closes with a voucher for 0.
#[test]
fn held_channels_add_up_over_days_and_a_provider_close_frees_them() {
    use ed25519_dalek::{Signer as _, SigningKey};
    let mut t = T::new();
    let voucher_key = SigningKey::from_bytes(&[42; 32]);
    let key = BytesN::from_array(&t.e, &voucher_key.verifying_key().to_bytes());
    t.owner_pins_key(&key);
    t.commitment_key = key;
    let e = &t.e;
    let before = t.balance(&t.account);
    let forward = |n: u32| e.ledger().set_sequence_number(e.ledger().sequence() + n);
    let mut channels = V::new();
    for day in 0..4 {
        e.ledger().set_timestamp(START_TS + day * 86_400);
        forward(LEDGERS_PER_DAY);
        channels.push(t.open(LIMIT));
    }

    t.owner_freezes(true);
    for ch in &channels {
        t.authorize(&t.owner, 0, call(ch, "close_start", &[], &[]));
        channel::Client::new(e, ch).close_start();
    }
    for _ in 0..5 {
        forward(9); // the wait is 10
        for ch in &channels {
            t.authorize(&t.owner, 0, call(ch, "refund", &[], &[]));
            assert!(channel::Client::new(e, ch).try_refund().is_err());
            assert!(t.agent_try_channel(ch, "close_start"));
        }
    }
    assert_eq!(t.balance(&t.account), before - 4 * LIMIT);

    for ch in &channels {
        let c = channel::Client::new(e, ch);
        let voucher: V<u8> = c.prepare_commitment(&0).iter().collect();
        let sig = BytesN::from_array(e, &voucher_key.sign(&voucher).to_bytes());
        c.mock_auths(&[MockAuth {
            address: &t.provider,
            invoke: &MockAuthInvoke {
                contract: ch,
                fn_name: "close",
                args: (0i128, sig.clone()).into_val(e),
                sub_invokes: &[],
            },
        }])
        .close(&0, &sig);
    }
    assert_eq!(t.balance(&t.account), before);
    assert_eq!(t.balance(&t.provider), 0);
    assert!(t.guard.frozen(&t.agent_rule, &t.account));
}
