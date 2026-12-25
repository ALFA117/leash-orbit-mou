//! End-to-end tests: Pepe's smart account (OpenZeppelin), the official
//! one-way-channel factory and channel, a Stellar Asset Contract token, and
//! channel-guard. Agent operations use real authorization entries
//! (`set_auths`), so every call goes through `__check_auth` and the policy.
//! `mock_all_auths` is used only to set the scene (registering, minting).
extern crate std;

use core::cell::Cell;

use pepe_account::{MultisigContract, MultisigContractClient};
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractimpl,
    crypto::Hash,
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::{
        InvokeContractArgs, ScVal, SorobanAddressCredentials, SorobanAuthorizationEntry,
        SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials, VecM,
    },
    Address, Bytes, BytesN, Env, IntoVal, Map, String, TryFromVal, Val, Vec,
};
use stellar_accounts::smart_account::{
    self, AuthPayload, ContextRuleType, Signer, SmartAccountError,
};

use crate::{ChannelGuard, ChannelGuardClient, ChannelInfo, GuardParams};

#[allow(clippy::too_many_arguments)] // generated client: `open` takes seven arguments
mod channel_factory {
    soroban_sdk::contractimport!(file = "../testdata/channel_factory.wasm");
}
mod channel {
    soroban_sdk::contractimport!(file = "../testdata/channel.wasm");
}

const USDC: i128 = 10_000_000; // 7 decimals
const LIMIT: i128 = 5 * USDC;
const MAX_WAIT: u32 = 100;
const MAX_PAYMENT: i128 = 2 * USDC;
const START_TS: u64 = 1_800_000_000;

/// Accepts any signature: these tests are about the policy, not the verifier.
#[contract]
struct MockVerifier;

#[contractimpl]
impl MockVerifier {
    pub fn verify(_e: &Env, _hash: Bytes, _key_data: Val, _sig_data: Val) -> bool {
        true
    }
    pub fn canonicalize_key(e: &Env, key_data: Val) -> Bytes {
        Bytes::try_from_val(e, &key_data).unwrap()
    }
    pub fn batch_canonicalize_key(e: &Env, key_data: Vec<Val>) -> Vec<Bytes> {
        Vec::from_iter(
            e,
            key_data.iter().map(|k| Bytes::try_from_val(e, &k).unwrap()),
        )
    }
}

/// A smart account that runs the OpenZeppelin checks and nothing more: a third-party wallet
/// with channel-guard attached that does not call `assert_settled` from its `__check_auth`.
/// Same two rules as Pepe's account.
#[contract]
struct PlainAccount;

#[contractimpl]
impl PlainAccount {
    pub fn __constructor(
        e: &Env,
        owners: Vec<Signer>,
        agent: Signer,
        guard: Address,
        guard_params: GuardParams,
    ) {
        smart_account::add_context_rule(
            e,
            &ContextRuleType::Default,
            &String::from_str(e, "owner"),
            None,
            &owners,
            &Map::new(e),
        );
        let mut policies = Map::new(e);
        policies.set(guard, guard_params.into_val(e));
        smart_account::add_context_rule(
            e,
            &ContextRuleType::Default,
            &String::from_str(e, "agent"),
            None,
            &Vec::from_array(e, [agent]),
            &policies,
        );
    }
}

#[contractimpl]
impl CustomAccountInterface for PlainAccount {
    type Error = SmartAccountError;
    type Signature = AuthPayload;

    fn __check_auth(
        e: Env,
        signature_payload: Hash<32>,
        signatures: AuthPayload,
        auth_contexts: Vec<Context>,
    ) -> Result<(), SmartAccountError> {
        smart_account::do_check_auth(&e, &signature_payload, &signatures, &auth_contexts)
    }
}

fn sv<T: IntoVal<Env, Val>>(e: &Env, v: T) -> ScVal {
    ScVal::try_from_val(e, &v.into_val(e)).unwrap()
}

fn call(
    contract: &Address,
    name: &str,
    args: &[ScVal],
    subs: &[SorobanAuthorizedInvocation],
) -> SorobanAuthorizedInvocation {
    SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: contract.into(),
            function_name: name.try_into().unwrap(),
            args: args.to_vec().try_into().unwrap(),
        }),
        sub_invocations: if subs.is_empty() {
            VecM::default()
        } else {
            subs.to_vec().try_into().unwrap()
        },
    }
}

fn contexts(inv: &SorobanAuthorizedInvocation) -> u32 {
    1 + inv.sub_invocations.iter().map(contexts).sum::<u32>()
}

/// Which smart account the agent's key lives in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Wallet {
    /// Pepe's account (`contracts/pepe-account`).
    Pepe,
    /// [`PlainAccount`].
    Plain,
}

struct T {
    e: Env,
    account: Address,
    /// The smart account's own functions (`add_context_rule`, `remove_policy`, ...). Only Pepe's
    /// account has them: [`PlainAccount`] implements `__check_auth` and nothing else.
    account_client: MultisigContractClient<'static>,
    guard: ChannelGuardClient<'static>,
    verifier: Address,
    factory: Address,
    token: TokenClient<'static>,
    owner: Signer,
    agent: Signer,
    agent_rule: u32,
    provider: Address,
    /// An address the agent may pay directly, up to [`MAX_PAYMENT`] at a time.
    merchant: Address,
    mallory: Address,
    commitment_key: BytesN<32>,
    params: GuardParams,
    nonce: Cell<i64>,
    salt: Cell<u32>,
}

impl T {
    /// Pepe's account with channel-guard on its agent rule, holding 100 USDC.
    fn new() -> Self {
        Self::with(Wallet::Pepe)
    }

    /// The same set-up in a [`PlainAccount`].
    fn plain() -> Self {
        Self::with(Wallet::Plain)
    }

    fn with(wallet: Wallet) -> Self {
        let e = Env::default();
        e.mock_all_auths();
        e.ledger().set_timestamp(START_TS);
        e.ledger().set_sequence_number(1_000);

        let verifier = e.register(MockVerifier, ());
        let owner = Signer::External(verifier.clone(), Bytes::from_array(&e, &[1; 32]));
        let agent = Signer::External(verifier.clone(), Bytes::from_array(&e, &[2; 32]));
        let admin = Address::generate(&e);
        let sac = e.register_stellar_asset_contract_v2(admin);
        let token = TokenClient::new(&e, &sac.address());

        let wasm = e.deployer().upload_contract_wasm(channel::WASM);
        let factory = e.register(channel_factory::WASM, (Address::generate(&e), wasm));

        let guard_addr = e.register(ChannelGuard, ());
        let guard = ChannelGuardClient::new(&e, &guard_addr);
        let provider = Address::generate(&e);
        let merchant = Address::generate(&e);
        let mallory = Address::generate(&e);

        let params = GuardParams {
            factory: factory.clone(),
            token: token.address.clone(),
            providers: vec![&e, provider.clone()],
            commitment_key: BytesN::from_array(&e, &[5; 32]),
            daily_limit: LIMIT,
            max_refund_wait: MAX_WAIT,
            merchants: vec![&e, merchant.clone()],
            max_payment: MAX_PAYMENT,
        };
        let args = (
            vec![&e, owner.clone()],
            agent.clone(),
            guard_addr.clone(),
            params.clone(),
        );
        let account = match wallet {
            Wallet::Pepe => e.register(MultisigContract, args),
            Wallet::Plain => e.register(PlainAccount, args),
        };
        let account_client = MultisigContractClient::new(&e, &account);
        StellarAssetClient::new(&e, &token.address).mint(&account, &(100 * USDC));
        let agent_rule = 1u32;

        T {
            commitment_key: BytesN::from_array(&e, &[5; 32]),
            e,
            account,
            account_client,
            guard,
            verifier,
            factory,
            token,
            owner,
            agent,
            agent_rule,
            provider,
            merchant,
            mallory,
            params,
            nonce: Cell::new(0),
            salt: Cell::new(0),
        }
    }

    /// Installs a signed authorization entry of `signer` under `rule`, for every context.
    fn authorize(&self, signer: &Signer, rule: u32, inv: SorobanAuthorizedInvocation) {
        let ids: std::vec::Vec<u32> = (0..contexts(&inv)).map(|_| rule).collect();
        self.authorize_with(&[signer], &ids, inv);
    }

    /// Installs a signed authorization entry of `signers`, with one rule id per context of
    /// `inv` in depth-first order (the order `__check_auth` receives them).
    fn authorize_with(
        &self,
        signers: &[&Signer],
        rule_ids: &[u32],
        inv: SorobanAuthorizedInvocation,
    ) {
        let n = self.nonce.get() + 1;
        self.nonce.set(n);
        let mut sigs = Map::new(&self.e);
        for s in signers {
            sigs.set((*s).clone(), Bytes::from_array(&self.e, &[9; 64]));
        }
        let payload = AuthPayload {
            signers: sigs,
            context_rule_ids: Vec::from_slice(&self.e, rule_ids),
        };
        self.e.set_auths(&[SorobanAuthorizationEntry {
            credentials: SorobanCredentials::Address(SorobanAddressCredentials {
                address: (&self.account).into(),
                nonce: n,
                signature_expiration_ledger: self.e.ledger().sequence() + 100,
                signature: sv(&self.e, payload),
            }),
            root_invocation: inv,
        }]);
    }

    /// Salts `[1; 32]`, `[2; 32]`, ... and, past 255, the counter in the first four bytes.
    fn next_salt(&self) -> BytesN<32> {
        let n = self.salt.get() + 1;
        self.salt.set(n);
        let mut bytes = [n as u8; 32];
        if n > 255 {
            bytes[..4].copy_from_slice(&n.to_be_bytes());
        }
        BytesN::from_array(&self.e, &bytes)
    }

    /// The signed tree of an honest `open`: the factory call, the channel's constructor under
    /// it and the deposit under that.
    #[allow(clippy::too_many_arguments)]
    fn open_tree(
        &self,
        salt: &BytesN<32>,
        token: &Address,
        to: &Address,
        amount: i128,
        wait: u32,
        key: &BytesN<32>,
    ) -> SorobanAuthorizedInvocation {
        let e = &self.e;
        let ch = self
            .guard
            .channel_address(&self.factory, &self.account, salt);
        let ctor_args = [
            sv(e, token.clone()),
            sv(e, self.account.clone()),
            sv(e, key.clone()),
            sv(e, to.clone()),
            sv(e, amount),
            sv(e, wait),
        ];
        let transfer = call(
            token,
            "transfer",
            &[
                sv(e, self.account.clone()),
                sv(e, ch.clone()),
                sv(e, amount),
            ],
            &[],
        );
        let ctor = call(&ch, "__constructor", &ctor_args, &[transfer]);
        let mut open_args = std::vec![sv(e, salt.clone())];
        open_args.extend_from_slice(&ctor_args);
        call(&self.factory, "open", &open_args, &[ctor])
    }

    /// `signer` opens a channel to `to` under `rule`, for voucher key `key`. `Err` if refused.
    #[allow(clippy::too_many_arguments)]
    fn try_open_by(
        &self,
        signer: &Signer,
        rule: u32,
        token: &Address,
        to: &Address,
        amount: i128,
        wait: u32,
        key: &BytesN<32>,
    ) -> Result<Address, ()> {
        let salt = self.next_salt();
        self.authorize(
            signer,
            rule,
            self.open_tree(&salt, token, to, amount, wait, key),
        );
        match channel_factory::Client::new(&self.e, &self.factory).try_open(
            &salt,
            token,
            &self.account,
            key,
            to,
            &amount,
            &wait,
        ) {
            Ok(Ok(ch)) => Ok(ch),
            _ => Err(()),
        }
    }

    /// The agent opens a channel to `to` funded with `amount`, through the agent rule.
    fn open_with(&self, token: &Address, to: &Address, amount: i128, wait: u32) -> Address {
        let e = &self.e;
        let salt = self.next_salt();
        self.authorize(
            &self.agent,
            self.agent_rule,
            self.open_tree(&salt, token, to, amount, wait, &self.commitment_key),
        );
        channel_factory::Client::new(e, &self.factory).open(
            &salt,
            token,
            &self.account,
            &self.commitment_key,
            to,
            &amount,
            &wait,
        )
    }

    fn open(&self, amount: i128) -> Address {
        self.open_with(
            &self.token.address.clone(),
            &self.provider.clone(),
            amount,
            10,
        )
    }

    fn top_up(&self, ch: &Address, amount: i128) {
        let e = &self.e;
        let transfer = call(
            &self.token.address,
            "transfer",
            &[
                sv(e, self.account.clone()),
                sv(e, ch.clone()),
                sv(e, amount),
            ],
            &[],
        );
        self.authorize(
            &self.agent,
            self.agent_rule,
            call(ch, "top_up", &[sv(e, amount)], &[transfer]),
        );
        channel::Client::new(e, ch).top_up(&amount);
    }

    fn agent_transfer(&self, to: &Address, amount: i128) {
        let e = &self.e;
        self.authorize(
            &self.agent,
            self.agent_rule,
            call(
                &self.token.address,
                "transfer",
                &[
                    sv(e, self.account.clone()),
                    sv(e, to.clone()),
                    sv(e, amount),
                ],
                &[],
            ),
        );
        self.token.transfer(&self.account, to, &amount);
    }

    fn balance(&self, who: &Address) -> i128 {
        self.token.balance(who)
    }
}

// ---------------------------------------------------------------- happy path

#[test]
fn agent_opens_channel_with_approved_provider() {
    let t = T::new();
    let before = t.balance(&t.account);
    let ch = t.open(USDC);
    assert_eq!(t.balance(&ch), USDC);
    assert_eq!(t.balance(&t.account), before - USDC);
    assert_eq!(t.guard.spent_today(&t.agent_rule, &t.account), USDC);
    assert_eq!(
        t.guard.channel_provider(&t.account, &ch),
        Some(t.provider.clone())
    );
    let c = channel::Client::new(&t.e, &ch);
    assert_eq!(c.to(), t.provider);
    assert_eq!(c.from(), t.account);
}

#[test]
fn predicted_channel_address_matches_factory() {
    let t = T::new();
    let salt = BytesN::from_array(&t.e, &[1; 32]);
    let predicted = t.guard.channel_address(&t.factory, &t.account, &salt);
    let ch = t.open(USDC); // first salt is [1; 32]
    assert_eq!(predicted, ch);
}

#[test]
fn agent_tops_up_within_budget() {
    let t = T::new();
    let ch = t.open(USDC);
    t.top_up(&ch, 2 * USDC);
    assert_eq!(t.balance(&ch), 3 * USDC);
    assert_eq!(t.guard.spent_today(&t.agent_rule, &t.account), 3 * USDC);
}

#[test]
fn agent_recovers_funds_with_close_start_and_refund() {
    let t = T::new();
    let ch = t.open(USDC);
    let before = t.balance(&t.account);
    let c = channel::Client::new(&t.e, &ch);
    t.authorize(&t.agent, t.agent_rule, call(&ch, "close_start", &[], &[]));
    c.close_start();
    t.e.ledger()
        .set_sequence_number(t.e.ledger().sequence() + 11);
    t.authorize(&t.agent, t.agent_rule, call(&ch, "refund", &[], &[]));
    c.refund();
    assert_eq!(t.balance(&t.account), before + USDC);
    assert_eq!(t.balance(&ch), 0);
}

#[test]
fn budget_resets_the_next_day() {
    let t = T::new();
    t.open(LIMIT);
    t.e.ledger().set_timestamp(START_TS + crate::guard::DAY);
    t.open(LIMIT);
    assert_eq!(t.guard.spent_today(&t.agent_rule, &t.account), LIMIT);
}

/// The window is the UTC calendar day, not a rolling 24 hours: the full limit just before
/// midnight UTC and the full limit again just after it, five seconds apart. Pinned so that
/// changing it is a deliberate decision (documented in the guard and in the guide).
#[test]
fn twice_the_daily_limit_can_leave_within_seconds_around_midnight_utc() {
    let t = T::new();
    let midnight = (START_TS / crate::guard::DAY + 1) * crate::guard::DAY;
    t.e.ledger().set_timestamp(midnight - 2);
    t.open(LIMIT);
    t.e.ledger().set_timestamp(midnight + 3);
    t.e.ledger()
        .set_sequence_number(t.e.ledger().sequence() + 1);
    t.open(LIMIT);
    assert_eq!(t.balance(&t.account), 100 * USDC - 2 * LIMIT);
    assert_eq!(t.guard.spent_today(&t.agent_rule, &t.account), LIMIT);
}

/// One deployed channel-guard serves many accounts: budgets and channels are per account.
#[test]
fn accounts_sharing_one_guard_do_not_share_budgets() {
    let mut t = T::new();
    let first = t.account.clone();
    let ch = t.open(LIMIT);

    let second = t.e.register(
        MultisigContract,
        (
            vec![&t.e, t.owner.clone()],
            t.agent.clone(),
            t.guard.address.clone(),
            t.guard.params(&t.agent_rule, &first),
        ),
    );
    t.e.mock_all_auths();
    StellarAssetClient::new(&t.e, &t.token.address).mint(&second, &(10 * USDC));
    t.account = second.clone();
    t.open(2 * USDC);

    assert_eq!(t.guard.spent_today(&t.agent_rule, &first), LIMIT);
    assert_eq!(t.guard.spent_today(&t.agent_rule, &second), 2 * USDC);
    assert_eq!(t.guard.channel_provider(&second, &ch), None);
}

#[test]
fn owner_can_approve_a_new_provider() {
    let t = T::new();
    let e = &t.e;
    let providers = vec![e, t.provider.clone(), t.mallory.clone()];
    t.authorize(
        &t.owner,
        0,
        call(
            &t.guard.address,
            "set_providers",
            &[
                sv(e, providers.clone()),
                sv(e, t.agent_rule),
                sv(e, t.account.clone()),
            ],
            &[],
        ),
    );
    t.guard.set_providers(&providers, &t.agent_rule, &t.account);
    let ch = t.open_with(&t.token.address.clone(), &t.mallory.clone(), USDC, 10);
    assert_eq!(t.balance(&ch), USDC);
}

impl T {
    /// The owner (rule 0) caps one provider's daily share.
    fn owner_caps(&self, provider: &Address, limit: i128) {
        let e = &self.e;
        self.authorize(
            &self.owner,
            0,
            call(
                &self.guard.address,
                "set_provider_limit",
                &[
                    sv(e, provider.clone()),
                    sv(e, limit),
                    sv(e, self.agent_rule),
                    sv(e, self.account.clone()),
                ],
                &[],
            ),
        );
        self.guard
            .set_provider_limit(provider, &limit, &self.agent_rule, &self.account);
    }

    fn approve_mallory_too(&self) {
        let e = &self.e;
        let providers = vec![e, self.provider.clone(), self.mallory.clone()];
        self.authorize(
            &self.owner,
            0,
            call(
                &self.guard.address,
                "set_providers",
                &[
                    sv(e, providers.clone()),
                    sv(e, self.agent_rule),
                    sv(e, self.account.clone()),
                ],
                &[],
            ),
        );
        self.guard
            .set_providers(&providers, &self.agent_rule, &self.account);
    }
}

#[test]
fn provider_limit_caps_one_provider_and_leaves_the_rest_of_the_budget() {
    let t = T::new();
    t.approve_mallory_too();
    t.owner_caps(&t.provider.clone(), USDC);
    t.open(USDC);
    assert_eq!(
        t.guard
            .provider_spent_today(&t.agent_rule, &t.account, &t.provider),
        USDC
    );
    assert_eq!(
        t.guard
            .provider_limit(&t.agent_rule, &t.account, &t.provider),
        Some(USDC)
    );
    // The other approved provider still gets the rest of the daily budget.
    t.open_with(&t.token.address.clone(), &t.mallory.clone(), 4 * USDC, 10);
    assert_eq!(t.guard.spent_today(&t.agent_rule, &t.account), LIMIT);
}

#[test]
fn provider_limit_counts_spend_from_before_it_was_set_and_resets_daily() {
    let t = T::new();
    t.open(2 * USDC);
    t.owner_caps(&t.provider.clone(), 3 * USDC);
    t.open(USDC); // 3 of 3
    t.e.ledger().set_timestamp(START_TS + crate::guard::DAY);
    assert_eq!(
        t.guard
            .provider_spent_today(&t.agent_rule, &t.account, &t.provider),
        0
    );
    t.open(3 * USDC);
}

#[test]
fn owner_removes_a_provider_limit_with_zero() {
    let t = T::new();
    t.owner_caps(&t.provider.clone(), USDC);
    t.owner_caps(&t.provider.clone(), 0);
    assert_eq!(
        t.guard
            .provider_limit(&t.agent_rule, &t.account, &t.provider),
        None
    );
    t.open(3 * USDC);
}

// ---------------------------------------------------------------- attacks

impl T {
    /// The owner (rule 0) replaces the allowlist with only `keep`.
    fn owner_keeps_only(&self, keep: &Address) {
        let e = &self.e;
        let providers = vec![e, keep.clone()];
        self.authorize(
            &self.owner,
            0,
            call(
                &self.guard.address,
                "set_providers",
                &[
                    sv(e, providers.clone()),
                    sv(e, self.agent_rule),
                    sv(e, self.account.clone()),
                ],
                &[],
            ),
        );
        self.guard
            .set_providers(&providers, &self.agent_rule, &self.account);
    }
}

impl T {
    /// The owner's emergency stop.
    fn owner_freezes(&self, frozen: bool) {
        let e = &self.e;
        self.authorize(
            &self.owner,
            0,
            call(
                &self.guard.address,
                "set_frozen",
                &[
                    sv(e, frozen),
                    sv(e, self.agent_rule),
                    sv(e, self.account.clone()),
                ],
                &[],
            ),
        );
        self.guard
            .set_frozen(&frozen, &self.agent_rule, &self.account);
    }

    /// The owner replaces the allowlist.
    fn owner_sets(&self, providers: Vec<Address>) {
        let e = &self.e;
        self.authorize(
            &self.owner,
            0,
            call(
                &self.guard.address,
                "set_providers",
                &[
                    sv(e, providers.clone()),
                    sv(e, self.agent_rule),
                    sv(e, self.account.clone()),
                ],
                &[],
            ),
        );
        self.guard
            .set_providers(&providers, &self.agent_rule, &self.account);
    }
}

#[test]
#[should_panic(expected = "Error(Contract, #4114)")] // Frozen
fn attack_open_while_frozen() {
    let t = T::new();
    t.owner_freezes(true);
    t.open(USDC);
}

#[test]
#[should_panic(expected = "Error(Contract, #4114)")] // Frozen
fn attack_top_up_while_frozen() {
    let t = T::new();
    let ch = t.open(USDC);
    t.owner_freezes(true);
    t.top_up(&ch, USDC);
}

/// Before v5 a freeze emptied the allowlist, so approving a provider while frozen
/// quietly unfroze the agent. Now the freeze is its own flag.
#[test]
#[should_panic(expected = "Error(Contract, #4114)")] // Frozen
fn approving_a_provider_while_frozen_does_not_unfreeze() {
    let t = T::new();
    t.owner_freezes(true);
    t.owner_sets(vec![&t.e, t.provider.clone(), t.mallory.clone()]);
    assert!(t.guard.frozen(&t.agent_rule, &t.account));
    t.open_with(&t.token.address.clone(), &t.mallory.clone(), USDC, 10);
}

/// The policy never runs: Soroban refuses to re-enter channel-guard while
/// `set_frozen` is on the stack, so a hijacked agent cannot lift its own freeze.
#[test]
#[should_panic(expected = "Contract re-entry is not allowed")]
fn attack_agent_lifts_its_own_freeze() {
    let t = T::new();
    t.owner_freezes(true);
    let e = &t.e;
    t.authorize(
        &t.agent,
        t.agent_rule,
        call(
            &t.guard.address,
            "set_frozen",
            &[sv(e, false), sv(e, t.agent_rule), sv(e, t.account.clone())],
            &[],
        ),
    );
    t.guard.set_frozen(&false, &t.agent_rule, &t.account);
}

/// A thief with Pepe's agent key, but not its voucher key, opens a channel whose
/// vouchers it could sign itself: refused.
#[test]
#[should_panic(expected = "Error(Contract, #4115)")] // CommitmentKeyNotApproved
fn attack_open_with_the_thiefs_own_voucher_key() {
    let mut t = T::new();
    t.commitment_key = BytesN::from_array(&t.e, &[66; 32]);
    t.open(USDC);
}

impl T {
    /// The owner pins a new voucher key, for example after rotating it.
    fn owner_pins_key(&self, key: &BytesN<32>) {
        let e = &self.e;
        self.authorize(
            &self.owner,
            0,
            call(
                &self.guard.address,
                "set_commitment_key",
                &[
                    sv(e, key.clone()),
                    sv(e, self.agent_rule),
                    sv(e, self.account.clone()),
                ],
                &[],
            ),
        );
        self.guard
            .set_commitment_key(key, &self.agent_rule, &self.account);
    }
}

#[test]
fn owner_rotates_the_voucher_key() {
    let mut t = T::new();
    let new_key = BytesN::from_array(&t.e, &[7; 32]);
    t.owner_pins_key(&new_key);
    t.commitment_key = new_key;
    let ch = t.open(USDC);
    assert_eq!(t.balance(&ch), USDC);
}

/// Freezing keeps today's spend and the provider's cap, and never traps money.
#[test]
fn frozen_agent_recovers_funds_and_unfreezing_keeps_the_limits() {
    let t = T::new();
    t.owner_caps(&t.provider.clone(), 2 * USDC);
    let ch = t.open(USDC);
    t.owner_freezes(true);
    let before = t.balance(&t.account);
    let c = channel::Client::new(&t.e, &ch);
    t.authorize(&t.agent, t.agent_rule, call(&ch, "close_start", &[], &[]));
    c.close_start();
    t.e.ledger()
        .set_sequence_number(t.e.ledger().sequence() + 11);
    t.authorize(&t.agent, t.agent_rule, call(&ch, "refund", &[], &[]));
    c.refund();
    assert_eq!(t.balance(&t.account), before + USDC);

    t.owner_freezes(false);
    assert!(!t.guard.frozen(&t.agent_rule, &t.account));
    assert_eq!(t.guard.spent_today(&t.agent_rule, &t.account), USDC);
    assert_eq!(
        t.guard
            .provider_limit(&t.agent_rule, &t.account, &t.provider),
        Some(2 * USDC)
    );
    t.open(USDC);
}

/// A channel opened before the owner removed its provider takes no new money.
#[test]
#[should_panic(expected = "Error(Contract, #4104)")] // ProviderNotApproved
fn attack_top_up_channel_of_removed_provider() {
    let t = T::new();
    let ch = t.open(USDC);
    t.owner_keeps_only(&t.mallory.clone());
    t.top_up(&ch, USDC);
}

/// Removing a provider must not trap the money already in its channel.
#[test]
fn agent_recovers_funds_from_removed_provider() {
    let t = T::new();
    let ch = t.open(USDC);
    t.owner_keeps_only(&t.mallory.clone());
    let before = t.balance(&t.account);
    let c = channel::Client::new(&t.e, &ch);
    t.authorize(&t.agent, t.agent_rule, call(&ch, "close_start", &[], &[]));
    c.close_start();
    t.e.ledger()
        .set_sequence_number(t.e.ledger().sequence() + 11);
    t.authorize(&t.agent, t.agent_rule, call(&ch, "refund", &[], &[]));
    c.refund();
    assert_eq!(t.balance(&t.account), before + USDC);
}

#[test]
#[should_panic(expected = "Error(Contract, #4112)")] // ProviderBudgetExceeded
fn attack_open_over_provider_limit() {
    let t = T::new();
    t.owner_caps(&t.provider.clone(), USDC);
    t.open(2 * USDC);
}

#[test]
#[should_panic(expected = "Error(Contract, #4112)")] // ProviderBudgetExceeded
fn attack_top_up_over_provider_limit() {
    let t = T::new();
    t.owner_caps(&t.provider.clone(), 2 * USDC);
    let ch = t.open(USDC);
    t.top_up(&ch, 2 * USDC);
}

#[test]
#[should_panic(expected = "Contract re-entry is not allowed")]
fn attack_agent_lifts_its_own_provider_limit() {
    let t = T::new();
    let e = &t.e;
    t.owner_caps(&t.provider.clone(), USDC);
    let big = 100 * USDC;
    t.authorize(
        &t.agent,
        t.agent_rule,
        call(
            &t.guard.address,
            "set_provider_limit",
            &[
                sv(e, t.provider.clone()),
                sv(e, big),
                sv(e, t.agent_rule),
                sv(e, t.account.clone()),
            ],
            &[],
        ),
    );
    t.guard
        .set_provider_limit(&t.provider, &big, &t.agent_rule, &t.account);
}

#[test]
#[should_panic(expected = "Error(Contract, #4104)")] // ProviderNotApproved
fn attack_channel_to_unapproved_provider() {
    let t = T::new();
    t.open_with(&t.token.address.clone(), &t.mallory.clone(), USDC, 10);
}

#[test]
#[should_panic(expected = "Error(Contract, #4105)")] // BudgetExceeded
fn attack_open_over_daily_budget() {
    let t = T::new();
    t.open(3 * USDC);
    t.open(3 * USDC);
}

#[test]
#[should_panic(expected = "Error(Contract, #4105)")] // BudgetExceeded
fn attack_top_up_over_daily_budget() {
    let t = T::new();
    let ch = t.open(4 * USDC);
    t.top_up(&ch, 2 * USDC);
}

/// A bare transfer is a direct payment, and only merchants can receive those (v6; v5 #4110).
#[test]
#[should_panic(expected = "Error(Contract, #4116)")] // MerchantNotApproved
fn attack_direct_transfer_to_attacker() {
    let t = T::new();
    t.agent_transfer(&t.mallory.clone(), USDC);
}

/// Money into a channel only through `open` or `top_up`, which charge the provider's limit.
#[test]
#[should_panic(expected = "Error(Contract, #4116)")] // MerchantNotApproved
fn attack_direct_transfer_into_own_channel_skips_budget() {
    let t = T::new();
    let ch = t.open(USDC);
    t.agent_transfer(&ch, 10 * USDC);
}

/// The demo's attack #3: an approved provider is not a merchant (v6; v5 #4110).
#[test]
#[should_panic(expected = "Error(Contract, #4116)")] // MerchantNotApproved
fn attack_direct_transfer_to_an_approved_provider() {
    let t = T::new();
    t.agent_transfer(&t.provider.clone(), USDC);
}

#[test]
#[should_panic(expected = "Error(Contract, #4108)")] // WaitTooLong
fn attack_huge_refund_wait_locks_funds() {
    let t = T::new();
    t.open_with(
        &t.token.address.clone(),
        &t.provider.clone(),
        USDC,
        MAX_WAIT + 1,
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #4107)")] // WrongChannelTerms
fn attack_channel_in_other_token() {
    let t = T::new();
    let other =
        t.e.register_stellar_asset_contract_v2(Address::generate(&t.e));
    StellarAssetClient::new(&t.e, &other.address()).mint(&t.account, &USDC);
    t.e.mock_all_auths(); // minting used mocks; agent call below sets its own auth
    t.open_with(&other.address(), &t.provider.clone(), USDC, 10);
}

/// The policy never even runs: Soroban refuses to re-enter the policy contract
/// while `set_providers` is on the stack, so the agent cannot edit its leash.
#[test]
#[should_panic(expected = "Contract re-entry is not allowed")]
fn attack_agent_rewrites_its_own_allowlist() {
    let t = T::new();
    let e = &t.e;
    let providers = vec![e, t.mallory.clone()];
    t.authorize(
        &t.agent,
        t.agent_rule,
        call(
            &t.guard.address,
            "set_providers",
            &[
                sv(e, providers.clone()),
                sv(e, t.agent_rule),
                sv(e, t.account.clone()),
            ],
            &[],
        ),
    );
    t.guard.set_providers(&providers, &t.agent_rule, &t.account);
}

#[test]
#[should_panic(expected = "Error(Contract, #4102)")] // NotAllowed
fn attack_agent_approves_spender() {
    let t = T::new();
    let e = &t.e;
    t.authorize(
        &t.agent,
        t.agent_rule,
        call(
            &t.token.address,
            "approve",
            &[
                sv(e, t.account.clone()),
                sv(e, t.mallory.clone()),
                sv(e, USDC),
                sv(e, 2_000u32),
            ],
            &[],
        ),
    );
    t.token.approve(&t.account, &t.mallory, &USDC, &2_000);
}

#[test]
#[should_panic(expected = "Error(Contract, #4109)")] // UnknownChannel
fn attack_agent_upgrades_its_account() {
    let t = T::new();
    let e = &t.e;
    let h = BytesN::from_array(e, &[3; 32]);
    t.authorize(
        &t.agent,
        t.agent_rule,
        call(
            &t.account,
            "upgrade",
            &[sv(e, h.clone()), sv(e, t.account.clone())],
            &[],
        ),
    );
    t.account_client.upgrade(&h, &t.account);
}

// ------------------------------------- calls that are signed but never made

/// `__check_auth` sees every call in the signed tree, including calls the
/// transaction never makes. A thief can use that to get an approval now and
/// spend it later, or to rewrite what the policy remembers.
///
/// Pepe's account refuses such a tree whole: after the checks it asks the
/// guard whether an approval is still pending (`assert_settled`). A wallet
/// that does not ask (`T::plain()`) relies on approvals dying with their ledger.
impl T {
    /// The agent really calls `close_start` on `used`, and hides `extra` under it.
    fn close_start_hiding(&self, used: &Address, extra: SorobanAuthorizedInvocation) {
        self.authorize(
            &self.agent,
            self.agent_rule,
            call(used, "close_start", &[], &[extra]),
        );
        channel::Client::new(&self.e, used).close_start();
    }

    fn hidden_top_up(&self, ch: &Address, amount: i128) -> SorobanAuthorizedInvocation {
        call(ch, "top_up", &[sv(&self.e, amount)], &[])
    }

    fn hidden_open(
        &self,
        salt: &BytesN<32>,
        to: &Address,
        amount: i128,
    ) -> SorobanAuthorizedInvocation {
        self.hidden_open_with(salt, to, amount, &[])
    }

    /// An `open` with the channel's constructor under it, which arms the approval: the guard
    /// then accepts a plain token transfer to the channel's (still empty) address.
    fn hidden_open_armed(
        &self,
        salt: &BytesN<32>,
        to: &Address,
        amount: i128,
    ) -> SorobanAuthorizedInvocation {
        let e = &self.e;
        let ch = self
            .guard
            .channel_address(&self.factory, &self.account, salt);
        let ctor = call(
            &ch,
            "__constructor",
            &[
                sv(e, self.token.address.clone()),
                sv(e, self.account.clone()),
                sv(e, self.commitment_key.clone()),
                sv(e, to.clone()),
                sv(e, amount),
                sv(e, 10u32),
            ],
            &[],
        );
        self.hidden_open_with(salt, to, amount, &[ctor])
    }

    fn hidden_open_with(
        &self,
        salt: &BytesN<32>,
        to: &Address,
        amount: i128,
        subs: &[SorobanAuthorizedInvocation],
    ) -> SorobanAuthorizedInvocation {
        let e = &self.e;
        call(
            &self.factory,
            "open",
            &[
                sv(e, salt.clone()),
                sv(e, self.token.address.clone()),
                sv(e, self.account.clone()),
                sv(e, self.commitment_key.clone()),
                sv(e, to.clone()),
                sv(e, amount),
                sv(e, 10u32),
            ],
            subs,
        )
    }

    fn next_ledger(&self) {
        self.e
            .ledger()
            .set_sequence_number(self.e.ledger().sequence() + 1);
    }
}

/// Pepe's account refuses the hiding call itself (v6).
#[test]
#[should_panic(expected = "Error(Contract, #4110)")] // UnexpectedTransfer
fn attack_hidden_top_up_is_refused_by_pepes_account() {
    let t = T::new();
    let a = t.open(USDC);
    let b = t.open(USDC);
    t.close_start_hiding(&b, t.hidden_top_up(&a, 3 * USDC));
}

/// The v5 hole: a hidden `open` with its constructor arms an approval for an address where no
/// channel exists yet, and a bare transfer in the same ledger parks money there. Pepe's
/// account refuses the hiding call (v6).
#[test]
#[should_panic(expected = "Error(Contract, #4110)")] // UnexpectedTransfer
fn attack_hidden_open_is_refused_by_pepes_account() {
    let t = T::new();
    let b = t.open(USDC);
    let salt = t.next_salt();
    t.close_start_hiding(&b, t.hidden_open_armed(&salt, &t.provider, 3 * USDC));
}

/// The refused hidden open leaves nothing behind: no record, no charge, no event, and the
/// transfer it was meant to approve is refused.
#[test]
fn a_refused_hidden_open_leaves_no_money_anywhere() {
    let t = T::new();
    let b = t.open(USDC);
    let salt = t.next_salt();
    let parked = t.guard.channel_address(&t.factory, &t.account, &salt);
    let before = t.balance(&t.account);

    t.authorize(
        &t.agent,
        t.agent_rule,
        call(
            &b,
            "close_start",
            &[],
            &[t.hidden_open_armed(&salt, &t.provider, 3 * USDC)],
        ),
    );
    assert!(channel::Client::new(&t.e, &b).try_close_start().is_err());
    assert!(t.guard_events().events().is_empty());
    assert_eq!(t.guard.channel_info(&t.account, &parked), None);
    assert_eq!(t.guard.spent_today(&t.agent_rule, &t.account), USDC);

    let e = &t.e;
    t.authorize(
        &t.agent,
        t.agent_rule,
        call(
            &t.token.address,
            "transfer",
            &[
                sv(e, t.account.clone()),
                sv(e, parked.clone()),
                sv(e, 3 * USDC),
            ],
            &[],
        ),
    );
    assert!(t
        .token
        .try_transfer(&t.account, &parked, &(3 * USDC))
        .is_err());
    assert_eq!(t.balance(&parked), 0);
    assert_eq!(t.balance(&t.account), before);
}

/// KNOWN GAP (v6, deployed): a hidden `open` that carries its whole tree, deposit transfer
/// included, passes `assert_settled`, because the hidden transfer uses up the approval the
/// hidden constructor wrote. The transaction never makes those calls, so no money moves and no
/// channel is created, but the guard has already charged the deposit to today's budget,
/// recorded the salt and published `ChannelApproved` for a channel that does not exist. The
/// harm is to Pepe's own budget and to event readers; nothing can be taken: the address holds
/// no contract, and a real open with that salt is refused with #4113.
#[test]
fn known_gap_hidden_full_open_is_accepted_and_charges_the_budget_but_moves_nothing() {
    let t = T::new();
    let b = t.open(USDC);
    let salt = t.next_salt();
    let phantom = t.guard.channel_address(&t.factory, &t.account, &salt);
    let before = t.balance(&t.account);
    let spent = t.guard.spent_today(&t.agent_rule, &t.account);
    let tree = t.open_tree(
        &salt,
        &t.token.address,
        &t.provider,
        3 * USDC,
        10,
        &t.commitment_key,
    );
    t.close_start_hiding(&b, tree);

    use crate::guard::ChannelApproved;
    assert_eq!(
        t.guard_events(),
        [t.as_event(ChannelApproved {
            smart_account: t.account.clone(),
            context_rule_id: t.agent_rule,
            channel: phantom.clone(),
            provider: t.provider.clone(),
            amount: 3 * USDC,
            spent_today: spent + 3 * USDC,
            salt: salt.clone(),
            commitment_key: t.commitment_key.clone(),
            wait: 10,
        })]
    );
    assert_eq!(t.balance(&t.account), before);
    assert_eq!(t.balance(&phantom), 0);
    assert_eq!(
        t.guard.spent_today(&t.agent_rule, &t.account),
        spent + 3 * USDC
    );
    assert_eq!(
        t.guard.channel_info(&t.account, &phantom).unwrap().salt,
        salt
    );

    // The phantom channel cannot be funded or opened later.
    t.next_ledger();
    let e = &t.e;
    t.authorize(
        &t.agent,
        t.agent_rule,
        call(
            &t.token.address,
            "transfer",
            &[
                sv(e, t.account.clone()),
                sv(e, phantom.clone()),
                sv(e, USDC),
            ],
            &[],
        ),
    );
    assert!(t.token.try_transfer(&t.account, &phantom, &USDC).is_err());
    t.authorize(
        &t.agent,
        t.agent_rule,
        t.open_tree(
            &salt,
            &t.token.address,
            &t.provider,
            USDC,
            10,
            &t.commitment_key,
        ),
    );
    assert!(channel_factory::Client::new(e, &t.factory)
        .try_open(
            &salt,
            &t.token.address,
            &t.account,
            &t.commitment_key,
            &t.provider,
            &USDC,
            &10,
        )
        .is_err());
    assert_eq!(t.balance(&t.account), before);
    assert_eq!(t.balance(&phantom), 0);
}

/// After the hidden full open, the salt is spent: a real open with it is refused.
#[test]
#[should_panic(expected = "Error(Contract, #4113)")] // ChannelExists
fn known_gap_after_a_hidden_full_open_its_salt_cannot_be_opened() {
    let t = T::new();
    let b = t.open(USDC);
    let salt = t.next_salt();
    let tree = t.open_tree(
        &salt,
        &t.token.address,
        &t.provider,
        3 * USDC,
        10,
        &t.commitment_key,
    );
    t.close_start_hiding(&b, tree);
    t.next_ledger();
    t.authorize(
        &t.agent,
        t.agent_rule,
        t.open_tree(
            &salt,
            &t.token.address,
            &t.provider,
            USDC,
            10,
            &t.commitment_key,
        ),
    );
    channel_factory::Client::new(&t.e, &t.factory).open(
        &salt,
        &t.token.address,
        &t.account,
        &t.commitment_key,
        &t.provider,
        &USDC,
        &10,
    );
}

/// KNOWN GAP (v6, deployed), the same for `top_up`: a hidden `top_up` with its deposit
/// transfer under it passes `assert_settled`. No money moves; the deposit is charged to
/// today's budget.
#[test]
fn known_gap_hidden_full_top_up_is_accepted_and_charges_the_budget_but_moves_nothing() {
    let t = T::new();
    let a = t.open(USDC);
    let b = t.open(USDC);
    let before = t.balance(&t.account);
    let spent = t.guard.spent_today(&t.agent_rule, &t.account);
    t.close_start_hiding(&b, t.top_up_tree(&a, 3 * USDC));
    assert_eq!(t.balance(&t.account), before);
    assert_eq!(t.balance(&a), USDC);
    assert_eq!(
        t.guard.spent_today(&t.agent_rule, &t.account),
        spent + 3 * USDC
    );
}

/// KNOWN GAP (v6, deployed), the same for a direct payment: a signed `transfer` to an approved
/// merchant that the transaction never makes is charged to today's budget. It writes no
/// approval, so `assert_settled` has nothing to refuse. No money moves and no event is
/// published. The checks still apply: a hidden payment over `max_payment` is refused.
#[test]
fn known_gap_hidden_merchant_transfer() {
    let t = T::new();
    let b = t.open(USDC);
    let e = &t.e;
    let pay = |amount: i128| {
        call(
            &t.token.address,
            "transfer",
            &[
                sv(e, t.account.clone()),
                sv(e, t.merchant.clone()),
                sv(e, amount),
            ],
            &[],
        )
    };
    let before = t.balance(&t.account);
    let spent = t.guard.spent_today(&t.agent_rule, &t.account);

    // Over `max_payment` the hiding call is refused whole and nothing is charged.
    t.authorize(
        &t.agent,
        t.agent_rule,
        call(&b, "close_start", &[], &[pay(MAX_PAYMENT + 1)]),
    );
    assert!(channel::Client::new(e, &b).try_close_start().is_err());
    assert_eq!(t.guard.spent_today(&t.agent_rule, &t.account), spent);

    t.close_start_hiding(&b, pay(MAX_PAYMENT));
    assert!(t.guard_events().events().is_empty());
    assert_eq!(t.balance(&t.account), before);
    assert_eq!(t.balance(&t.merchant), 0);
    assert_eq!(
        t.guard.spent_today(&t.agent_rule, &t.account),
        spent + MAX_PAYMENT
    );
}

/// The same hole on a wallet that does not call `assert_settled`: the money is parked at the
/// channel's address. The owner gets it back with the salt (from `channel_info` or the
/// `ChannelApproved` event): through the owner rule, open the channel with that salt, to
/// itself, with no deposit and no wait, then close it and take the refund.
#[test]
fn on_a_plain_wallet_the_owner_recovers_parked_money_with_the_salt() {
    let t = T::plain();
    let b = t.open(USDC);
    let salt = t.next_salt();
    let parked = t.guard.channel_address(&t.factory, &t.account, &salt);
    let before = t.balance(&t.account);
    t.close_start_hiding(&b, t.hidden_open_armed(&salt, &t.provider, 3 * USDC));
    t.agent_transfer(&parked, 3 * USDC);
    assert_eq!(t.balance(&parked), 3 * USDC);
    assert_eq!(t.balance(&t.account), before - 3 * USDC);

    let e = &t.e;
    let info = t.guard.channel_info(&t.account, &parked).unwrap();
    assert_eq!(info.salt, salt);
    let ctor_args = [
        sv(e, t.token.address.clone()),
        sv(e, t.account.clone()),
        sv(e, info.commitment_key.clone()),
        sv(e, t.account.clone()),
        sv(e, 0i128),
        sv(e, 0u32),
    ];
    let mut open_args = std::vec![sv(e, info.salt.clone())];
    open_args.extend_from_slice(&ctor_args);
    t.authorize(
        &t.owner,
        0,
        call(
            &t.factory,
            "open",
            &open_args,
            &[call(&parked, "__constructor", &ctor_args, &[])],
        ),
    );
    let opened = channel_factory::Client::new(e, &t.factory).open(
        &info.salt,
        &t.token.address,
        &t.account,
        &info.commitment_key,
        &t.account,
        &0,
        &0,
    );
    assert_eq!(opened, parked);
    let c = channel::Client::new(e, &parked);
    t.authorize(&t.owner, 0, call(&parked, "close_start", &[], &[]));
    c.close_start();
    t.authorize(&t.owner, 0, call(&parked, "refund", &[], &[]));
    c.refund();
    assert_eq!(t.balance(&parked), 0);
    assert_eq!(t.balance(&t.account), before);
}

#[test]
#[should_panic(expected = "Error(Contract, #4114)")] // Frozen
fn attack_deposit_approved_before_the_freeze_is_used_after_it() {
    let t = T::plain();
    let a = t.open(USDC);
    let b = t.open(USDC);
    t.close_start_hiding(&b, t.hidden_top_up(&a, 3 * USDC));
    t.owner_freezes(true);
    t.next_ledger();
    t.agent_transfer(&a, 3 * USDC);
}

/// The v3 hole without a freeze: an approval saved in one ledger cannot pay in a later one.
/// There the transfer is a direct payment, and a channel is not a merchant (v6; v5 #4110).
#[test]
#[should_panic(expected = "Error(Contract, #4116)")] // MerchantNotApproved
fn attack_deposit_approved_in_one_ledger_is_used_in_a_later_one() {
    let t = T::plain();
    let a = t.open(USDC);
    let b = t.open(USDC);
    t.close_start_hiding(&b, t.hidden_top_up(&a, 3 * USDC));
    t.next_ledger();
    t.agent_transfer(&a, 3 * USDC);
}

/// Same attack inside one ledger, where the approval has not expired yet.
#[test]
#[should_panic(expected = "Error(Contract, #4114)")] // Frozen
fn attack_deposit_approved_in_the_same_ledger_as_the_freeze() {
    let t = T::plain();
    let a = t.open(USDC);
    let b = t.open(USDC);
    t.close_start_hiding(&b, t.hidden_top_up(&a, 3 * USDC));
    t.owner_freezes(true);
    t.agent_transfer(&a, 3 * USDC);
}

/// A hidden `open` for the salt of an existing channel would record it under another
/// provider. Refused while the tree is checked, on any wallet.
#[test]
#[should_panic(expected = "Error(Contract, #4113)")] // ChannelExists
fn attack_relabel_a_channel_to_dodge_its_removed_provider() {
    let t = T::new();
    let other = Address::generate(&t.e);
    let salt = BytesN::from_array(&t.e, &[1; 32]); // the salt of the first channel
    t.owner_sets(vec![&t.e, t.provider.clone(), other.clone()]);
    let a = t.open(USDC);
    let b = t.open(USDC);
    t.owner_keeps_only(&other);
    t.close_start_hiding(&b, t.hidden_open(&salt, &other, USDC));
    t.next_ledger();
    t.top_up(&a, USDC);
}

/// An approval that was never used must not block the next honest payment.
#[test]
fn an_unused_approval_expires_with_its_ledger() {
    let t = T::plain();
    let a = t.open(USDC);
    let b = t.open(USDC);
    t.close_start_hiding(&b, t.hidden_top_up(&a, USDC));
    t.next_ledger();
    t.open(USDC);
    assert_eq!(t.guard.spent_today(&t.agent_rule, &t.account), 4 * USDC);
}

/// Pepe's account calls `assert_settled` only for the agent's rule: the owner's calls to the
/// guard's setters would otherwise be refused as re-entry.
#[test]
fn the_owner_still_manages_the_guard_through_pepes_account() {
    let t = T::new();
    let ch = t.open(USDC);
    t.owner_sets(vec![&t.e, t.provider.clone(), t.mallory.clone()]);
    t.owner_caps(&t.mallory, USDC);
    t.owner_pins_key(&BytesN::from_array(&t.e, &[7; 32]));
    t.owner_sets_terms(&t.factory, &t.token.address, 50);
    t.owner_freezes(true);
    t.owner_freezes(false);
    let e = &t.e;
    t.authorize(
        &t.owner,
        0,
        call(
            &t.guard.address,
            "set_daily_limit",
            &[
                sv(e, 2 * LIMIT),
                sv(e, t.agent_rule),
                sv(e, t.account.clone()),
            ],
            &[],
        ),
    );
    t.guard
        .set_daily_limit(&(2 * LIMIT), &t.agent_rule, &t.account);
    let p = t.guard.params(&t.agent_rule, &t.account);
    assert_eq!(p.providers.len(), 2);
    assert_eq!(p.daily_limit, 2 * LIMIT);
    assert_eq!(p.max_refund_wait, 50);
    assert_eq!(p.commitment_key, BytesN::from_array(&t.e, &[7; 32]));
    assert_eq!(
        t.guard
            .provider_limit(&t.agent_rule, &t.account, &t.mallory),
        Some(USDC)
    );
    assert!(!t.guard.frozen(&t.agent_rule, &t.account));
    // And the agent's honest refund still goes through the new check.
    let c = channel::Client::new(&t.e, &ch);
    t.authorize(&t.agent, t.agent_rule, call(&ch, "close_start", &[], &[]));
    c.close_start();
}

// ------------------------------------------- each channel's voucher key and rule (v6)

#[test]
fn the_guard_records_each_channels_provider_key_salt_and_rule() {
    let t = T::new();
    let ch = t.open(USDC);
    assert_eq!(
        t.guard.channel_info(&t.account, &ch),
        Some(ChannelInfo {
            provider: t.provider.clone(),
            commitment_key: t.commitment_key.clone(),
            salt: BytesN::from_array(&t.e, &[1; 32]),
            rule_id: t.agent_rule,
        })
    );
    assert_eq!(
        t.guard.channel_provider(&t.account, &ch),
        Some(t.provider.clone())
    );
    assert_eq!(t.guard.channel_info(&t.account, &t.mallory), None);
}

/// v5 checked the pinned voucher key only at `open`, so after the owner rotated it the
/// channels opened for the old key (whose vouchers the old key still signs) kept taking money.
#[test]
#[should_panic(expected = "Error(Contract, #4115)")] // CommitmentKeyNotApproved
fn attack_top_up_a_channel_opened_for_a_rotated_key() {
    let t = T::new();
    let ch = t.open(USDC);
    t.owner_pins_key(&BytesN::from_array(&t.e, &[7; 32]));
    t.top_up(&ch, USDC);
}

/// The same with the rotation between the approval and the deposit, in one ledger. Only a
/// wallet without `assert_settled` can leave an approval pending that long.
#[test]
#[should_panic(expected = "Error(Contract, #4115)")] // CommitmentKeyNotApproved
fn attack_deposit_approved_before_a_key_rotation_in_the_same_ledger() {
    let t = T::plain();
    let a = t.open(USDC);
    let b = t.open(USDC);
    t.close_start_hiding(&b, t.hidden_top_up(&a, USDC));
    t.owner_pins_key(&BytesN::from_array(&t.e, &[7; 32]));
    t.agent_transfer(&a, USDC);
}

/// Rotating the voucher key never traps money: the old channels still close and refund.
#[test]
fn channels_of_a_rotated_key_still_close_and_refund() {
    let t = T::new();
    let ch = t.open(USDC);
    t.owner_pins_key(&BytesN::from_array(&t.e, &[7; 32]));
    let before = t.balance(&t.account);
    let c = channel::Client::new(&t.e, &ch);
    t.authorize(&t.agent, t.agent_rule, call(&ch, "close_start", &[], &[]));
    c.close_start();
    t.e.ledger()
        .set_sequence_number(t.e.ledger().sequence() + 11);
    t.authorize(&t.agent, t.agent_rule, call(&ch, "refund", &[], &[]));
    c.refund();
    assert_eq!(t.balance(&t.account), before + USDC);
}

impl T {
    /// The owner adds a second agent rule, with its own key and channel-guard on the same terms.
    fn owner_adds_agent_rule(&self, key_byte: u8) -> (Signer, u32) {
        let e = &self.e;
        let signer = Signer::External(self.verifier.clone(), Bytes::from_array(e, &[key_byte; 32]));
        let name = String::from_str(e, "agent2");
        let signers = vec![e, signer.clone()];
        let mut policies: Map<Address, Val> = Map::new(e);
        policies.set(self.guard.address.clone(), self.params.clone().into_val(e));
        self.authorize(
            &self.owner,
            0,
            call(
                &self.account,
                "add_context_rule",
                &[
                    sv(e, ContextRuleType::Default),
                    sv(e, name.clone()),
                    sv(e, None::<u32>),
                    sv(e, signers.clone()),
                    sv(e, policies.clone()),
                ],
                &[],
            ),
        );
        let rule = self.account_client.add_context_rule(
            &ContextRuleType::Default,
            &name,
            &None,
            &signers,
            &policies,
        );
        (signer, rule.id)
    }

    /// The `top_up` tree of `ch`, with the deposit under it.
    fn top_up_tree(&self, ch: &Address, amount: i128) -> SorobanAuthorizedInvocation {
        let e = &self.e;
        let transfer = call(
            &self.token.address,
            "transfer",
            &[
                sv(e, self.account.clone()),
                sv(e, ch.clone()),
                sv(e, amount),
            ],
            &[],
        );
        call(ch, "top_up", &[sv(e, amount)], &[transfer])
    }
}

/// Channels belong to the rule that opened them: another agent rule on the same account,
/// with its own budget, cannot add money to them.
#[test]
#[should_panic(expected = "Error(Contract, #4109)")] // UnknownChannel
fn attack_second_agent_tops_up_a_channel_of_the_first() {
    let t = T::new();
    let ch = t.open(USDC);
    let (agent2, rule2) = t.owner_adds_agent_rule(3);
    t.authorize(&agent2, rule2, t.top_up_tree(&ch, USDC));
    channel::Client::new(&t.e, &ch).top_up(&USDC);
}

/// The deposit re-check looks at the rule too: the `top_up` checked under the channel's rule,
/// its transfer under the second rule.
#[test]
#[should_panic(expected = "Error(Contract, #4109)")] // UnknownChannel
fn attack_deposit_checked_under_another_rule() {
    let t = T::new();
    let ch = t.open(USDC);
    let (agent2, rule2) = t.owner_adds_agent_rule(3);
    t.authorize_with(
        &[&t.agent, &agent2],
        &[t.agent_rule, rule2],
        t.top_up_tree(&ch, USDC),
    );
    channel::Client::new(&t.e, &ch).top_up(&USDC);
}

// ------------------------------------------------------------------- events (v6)

impl T {
    /// The events channel-guard published in the last top-level call (none if it failed).
    fn guard_events(&self) -> soroban_sdk::testutils::ContractEvents {
        use soroban_sdk::testutils::Events as _;
        self.e
            .events()
            .all()
            .filter_by_contract(&self.guard.address)
    }

    fn as_event(&self, ev: impl soroban_sdk::Event) -> soroban_sdk::xdr::ContractEvent {
        ev.to_xdr(&self.e, &self.guard.address)
    }
}

#[test]
fn install_publishes_guard_installed_with_the_params() {
    use crate::guard::GuardInstalled;
    let t = T::new();
    let account = t.e.register(
        MultisigContract,
        (
            vec![&t.e, t.owner.clone()],
            t.agent.clone(),
            t.guard.address.clone(),
            t.params.clone(),
        ),
    );
    assert_eq!(
        t.guard_events(),
        [t.as_event(GuardInstalled {
            smart_account: account,
            context_rule_id: t.agent_rule,
            params: t.params.clone(),
        })]
    );
}

#[test]
fn an_open_publishes_channel_approved_with_its_rule_salt_key_and_wait() {
    use crate::guard::ChannelApproved;
    let t = T::new();
    let ch = t.open(USDC);
    assert_eq!(
        t.guard_events(),
        [t.as_event(ChannelApproved {
            smart_account: t.account.clone(),
            context_rule_id: t.agent_rule,
            channel: ch,
            provider: t.provider.clone(),
            amount: USDC,
            spent_today: USDC,
            salt: BytesN::from_array(&t.e, &[1; 32]),
            commitment_key: t.commitment_key.clone(),
            wait: 10,
        })]
    );
}

#[test]
fn a_top_up_publishes_top_up_approved_with_its_rule() {
    use crate::guard::TopUpApproved;
    let t = T::new();
    let ch = t.open(USDC);
    t.top_up(&ch, 2 * USDC);
    assert_eq!(
        t.guard_events(),
        [t.as_event(TopUpApproved {
            smart_account: t.account.clone(),
            context_rule_id: t.agent_rule,
            channel: ch,
            amount: 2 * USDC,
            spent_today: 3 * USDC,
        })]
    );
}

/// Owner changes carry the rule id as a topic too.
#[test]
fn a_freeze_publishes_freeze_changed_with_its_rule() {
    use crate::guard::FreezeChanged;
    let t = T::new();
    t.owner_freezes(true);
    assert_eq!(
        t.guard_events(),
        [t.as_event(FreezeChanged {
            smart_account: t.account.clone(),
            context_rule_id: t.agent_rule,
            frozen: true,
        })]
    );
}

// -------------------------------------------- owner terms and reinstalling (v6)

impl T {
    /// The owner takes channel-guard off the agent rule (`remove_policy`).
    fn owner_removes_guard(&self) {
        let e = &self.e;
        let id = self.account_client.get_policy_id(&self.guard.address);
        self.authorize(
            &self.owner,
            0,
            call(
                &self.account,
                "remove_policy",
                &[sv(e, self.agent_rule), sv(e, id)],
                &[],
            ),
        );
        self.account_client.remove_policy(&self.agent_rule, &id);
    }

    /// The owner puts channel-guard back on the agent rule (`add_policy`).
    fn owner_adds_guard(&self, params: &GuardParams) {
        let e = &self.e;
        self.authorize(
            &self.owner,
            0,
            call(
                &self.account,
                "add_policy",
                &[
                    sv(e, self.agent_rule),
                    sv(e, self.guard.address.clone()),
                    sv(e, params.clone()),
                ],
                &[],
            ),
        );
        let param: Val = params.clone().into_val(e);
        self.account_client
            .add_policy(&self.agent_rule, &self.guard.address, &param);
    }

    fn authorize_set_terms(
        &self,
        signer: &Signer,
        rule: u32,
        factory: &Address,
        token: &Address,
        wait: u32,
    ) {
        let e = &self.e;
        self.authorize(
            signer,
            rule,
            call(
                &self.guard.address,
                "set_terms",
                &[
                    sv(e, factory.clone()),
                    sv(e, token.clone()),
                    sv(e, wait),
                    sv(e, self.agent_rule),
                    sv(e, self.account.clone()),
                ],
                &[],
            ),
        );
    }

    /// The owner changes the factory, the token or the longest refund wait.
    fn owner_sets_terms(&self, factory: &Address, token: &Address, wait: u32) {
        self.authorize_set_terms(&self.owner, 0, factory, token, wait);
        self.guard
            .set_terms(factory, token, &wait, &self.agent_rule, &self.account);
    }
}

/// v5 deleted the freeze on uninstall, so removing and adding the policy lifted it.
#[test]
#[should_panic(expected = "Error(Contract, #4114)")] // Frozen
fn a_freeze_survives_removing_and_adding_the_policy() {
    let t = T::new();
    t.owner_freezes(true);
    t.owner_removes_guard();
    t.owner_adds_guard(&t.params);
    assert!(t.guard.frozen(&t.agent_rule, &t.account));
    t.open(USDC);
}

/// v5 deleted today's spend on uninstall, so a reinstall gave the agent a second budget.
#[test]
#[should_panic(expected = "Error(Contract, #4105)")] // BudgetExceeded
fn todays_spend_survives_removing_and_adding_the_policy() {
    let t = T::new();
    t.open(4 * USDC);
    t.owner_removes_guard();
    t.owner_adds_guard(&t.params);
    assert_eq!(t.guard.spent_today(&t.agent_rule, &t.account), 4 * USDC);
    t.open(2 * USDC);
}

#[test]
fn uninstall_deletes_only_the_params() {
    use crate::guard::GuardUninstalled;
    use crate::GuardError;
    let t = T::new();
    let ch = t.open(2 * USDC);
    t.owner_caps(&t.provider, 3 * USDC);
    t.owner_freezes(true);
    t.owner_removes_guard();
    assert_eq!(
        t.guard_events(),
        [t.as_event(GuardUninstalled {
            smart_account: t.account.clone(),
            context_rule_id: t.agent_rule,
        })]
    );
    assert_eq!(
        t.guard.try_params(&t.agent_rule, &t.account),
        Err(Ok(GuardError::NotInstalled.into()))
    );
    assert_eq!(t.guard.spent_today(&t.agent_rule, &t.account), 2 * USDC);
    assert!(t.guard.frozen(&t.agent_rule, &t.account));
    let (rule, provider) = (t.agent_rule, t.provider.clone());
    assert_eq!(
        t.guard.provider_limit(&rule, &t.account, &provider),
        Some(3 * USDC)
    );
    assert_eq!(
        t.guard.provider_spent_today(&rule, &t.account, &provider),
        2 * USDC
    );
    assert_eq!(t.guard.channel_provider(&t.account, &ch), Some(provider));
}

/// Why the docs say never to call `remove_policy` on the agent's rule: until the policy is
/// back, the rule has a signer and no policy, and the agent key can move any amount.
#[test]
fn removing_the_policy_unleashes_the_agent() {
    let t = T::new();
    t.owner_removes_guard();
    t.agent_transfer(&t.mallory, 60 * USDC);
    assert_eq!(t.balance(&t.mallory), 60 * USDC);
}

#[test]
fn set_terms_changes_the_wait_and_keeps_spend_and_freeze() {
    use crate::guard::TermsChanged;
    let t = T::new();
    t.open(USDC);
    t.owner_freezes(true);
    t.owner_sets_terms(&t.factory, &t.token.address, 200);
    assert_eq!(
        t.guard_events(),
        [t.as_event(TermsChanged {
            smart_account: t.account.clone(),
            context_rule_id: t.agent_rule,
            factory: t.factory.clone(),
            token: t.token.address.clone(),
            max_refund_wait: 200,
        })]
    );
    let p = t.guard.params(&t.agent_rule, &t.account);
    assert_eq!(p.max_refund_wait, 200);
    assert_eq!(
        GuardParams {
            max_refund_wait: MAX_WAIT,
            ..p
        },
        t.params
    );
    assert_eq!(t.guard.spent_today(&t.agent_rule, &t.account), USDC);
    assert!(t.guard.frozen(&t.agent_rule, &t.account));
    t.owner_freezes(false);
    let ch = t.open_with(&t.token.address, &t.provider, USDC, 150);
    assert_eq!(t.balance(&ch), USDC);
}

#[test]
fn set_terms_refuses_bad_terms() {
    use crate::GuardError;
    let t = T::new();
    let (factory, token) = (t.factory.clone(), t.token.address.clone());
    for (f, tk, wait) in [(&token, &token, MAX_WAIT), (&factory, &token, 0)] {
        t.authorize_set_terms(&t.owner, 0, f, tk, wait);
        assert_eq!(
            t.guard
                .try_set_terms(f, tk, &wait, &t.agent_rule, &t.account),
            Err(Ok(GuardError::InvalidParams.into()))
        );
    }
}

/// The agent cannot lift its own refund-wait cap: the guard is on the stack while
/// `set_terms` asks the account for authorization, so the account cannot call it again.
#[test]
#[should_panic(expected = "Contract re-entry is not allowed")]
fn attack_agent_changes_its_own_terms() {
    let t = T::new();
    t.authorize_set_terms(
        &t.agent,
        t.agent_rule,
        &t.factory,
        &t.token.address,
        u32::MAX,
    );
    t.guard.set_terms(
        &t.factory,
        &t.token.address,
        &u32::MAX,
        &t.agent_rule,
        &t.account,
    );
}

// ------------------------------------------- direct payments to merchants (v6)

impl T {
    /// The owner replaces the merchants and the largest single payment.
    fn owner_sets_merchants(&self, merchants: Vec<Address>, max_payment: i128) {
        self.authorize_set_merchants(&merchants, max_payment);
        self.guard
            .set_merchants(&merchants, &max_payment, &self.agent_rule, &self.account);
    }

    fn authorize_set_merchants(&self, merchants: &Vec<Address>, max_payment: i128) {
        let e = &self.e;
        self.authorize(
            &self.owner,
            0,
            call(
                &self.guard.address,
                "set_merchants",
                &[
                    sv(e, merchants.clone()),
                    sv(e, max_payment),
                    sv(e, self.agent_rule),
                    sv(e, self.account.clone()),
                ],
                &[],
            ),
        );
    }

    /// The keys of channel-guard's storage entries, persistent and temporary.
    fn guard_keys(&self) -> std::collections::BTreeSet<soroban_sdk::xdr::LedgerKey> {
        use soroban_sdk::xdr::{LedgerKey, LedgerKeyContractData, ScAddress, ScVal};
        let guard: ScAddress = (&self.guard.address).into();
        self.e
            .to_ledger_snapshot()
            .ledger_entries
            .into_iter()
            .map(|(k, _)| *k)
            .filter(|k| {
                matches!(k, LedgerKey::ContractData(LedgerKeyContractData { contract, key, .. })
                    if *contract == guard && *key != ScVal::LedgerKeyContractInstance)
            })
            .collect()
    }
}

#[test]
fn agent_pays_an_approved_merchant_within_budget() {
    let t = T::new();
    t.open(USDC);
    t.agent_transfer(&t.merchant, MAX_PAYMENT);
    assert_eq!(t.balance(&t.merchant), MAX_PAYMENT);
    assert_eq!(
        t.guard.spent_today(&t.agent_rule, &t.account),
        USDC + MAX_PAYMENT
    );
}

/// What an x402 facilitator checks in the simulation: the token's own transfer event and
/// nothing else, and no new entry in the guard (only the day counter changes).
#[test]
fn a_merchant_payment_publishes_only_the_token_event_and_creates_no_entry() {
    use soroban_sdk::testutils::Events as _;
    let t = T::new();
    let keys = t.guard_keys();
    t.agent_transfer(&t.merchant, USDC);
    let events = t.e.events().all();
    assert_eq!(events.events().len(), 1);
    assert_eq!(
        events.filter_by_contract(&t.token.address).events().len(),
        1
    );
    assert_eq!(t.guard_keys(), keys);
}

#[test]
#[should_panic(expected = "Error(Contract, #4117)")] // PaymentTooLarge
fn attack_payment_over_max_payment() {
    let t = T::new();
    t.agent_transfer(&t.merchant, MAX_PAYMENT + 1);
}

#[test]
#[should_panic(expected = "Error(Contract, #4117)")] // PaymentTooLarge
fn attack_payment_while_direct_payments_are_off() {
    let t = T::new();
    t.owner_sets_merchants(vec![&t.e, t.merchant.clone()], 0);
    t.agent_transfer(&t.merchant, 1);
}

#[test]
#[should_panic(expected = "Error(Contract, #4106)")] // InvalidAmount
fn attack_payment_of_zero() {
    let t = T::new();
    t.agent_transfer(&t.merchant, 0);
}

/// Direct payments and channel deposits share the rule's daily limit.
#[test]
#[should_panic(expected = "Error(Contract, #4105)")] // BudgetExceeded
fn attack_payment_over_what_is_left_of_the_budget() {
    let t = T::new();
    t.open(4 * USDC);
    t.agent_transfer(&t.merchant, 2 * USDC);
}

#[test]
#[should_panic(expected = "Error(Contract, #4105)")] // BudgetExceeded
fn attack_many_small_payments_over_the_budget() {
    let t = T::new();
    t.agent_transfer(&t.merchant, MAX_PAYMENT);
    t.agent_transfer(&t.merchant, MAX_PAYMENT);
    t.agent_transfer(&t.merchant, MAX_PAYMENT);
}

#[test]
#[should_panic(expected = "Error(Contract, #4114)")] // Frozen
fn attack_payment_while_frozen() {
    let t = T::new();
    t.owner_freezes(true);
    t.agent_transfer(&t.merchant, USDC);
}

#[test]
fn owner_sets_merchants() {
    use crate::guard::MerchantsChanged;
    let t = T::new();
    let merchants = vec![&t.e, t.mallory.clone()];
    t.owner_sets_merchants(merchants.clone(), USDC);
    assert_eq!(
        t.guard_events(),
        [t.as_event(MerchantsChanged {
            smart_account: t.account.clone(),
            context_rule_id: t.agent_rule,
            merchants: merchants.clone(),
            max_payment: USDC,
        })]
    );
    let p = t.guard.params(&t.agent_rule, &t.account);
    assert_eq!((p.merchants, p.max_payment), (merchants, USDC));
    t.agent_transfer(&t.mallory, USDC);
    assert_eq!(t.balance(&t.mallory), USDC);
}

#[test]
fn bad_merchant_settings_are_refused() {
    use crate::GuardError;
    let t = T::new();
    let invalid = Err(Ok(GuardError::InvalidParams.into()));
    let one = vec![&t.e, t.merchant.clone()];
    let mut many = Vec::new(&t.e);
    for _ in 0..=crate::guard::MAX_MERCHANTS {
        many.push_back(Address::generate(&t.e));
    }
    for (merchants, max) in [(&one, LIMIT + 1), (&one, -1), (&many, USDC)] {
        t.authorize_set_merchants(merchants, max);
        let r = t
            .guard
            .try_set_merchants(merchants, &max, &t.agent_rule, &t.account);
        assert_eq!(r, invalid);
    }
    // The daily limit cannot drop below the largest payment either.
    let e = &t.e;
    t.authorize(
        &t.owner,
        0,
        call(
            &t.guard.address,
            "set_daily_limit",
            &[
                sv(e, MAX_PAYMENT - 1),
                sv(e, t.agent_rule),
                sv(e, t.account.clone()),
            ],
            &[],
        ),
    );
    let r = t
        .guard
        .try_set_daily_limit(&(MAX_PAYMENT - 1), &t.agent_rule, &t.account);
    assert_eq!(r, invalid);
}

// ------------------------------------------------------------ storage lifetimes

impl T {
    /// Ledgers left before a channel-guard persistent entry is archived.
    fn ttl(&self, key: &crate::guard::Key) -> u32 {
        use soroban_sdk::testutils::storage::Persistent as _;
        self.e.as_contract(&self.guard.address, || {
            self.e.storage().persistent().get_ttl(key)
        })
    }
}

/// Records written on every open live 30 days, not 90, and are renewed only when under 7 days.
#[test]
fn channel_records_and_day_counters_live_30_days_and_params_90() {
    use crate::guard::Key;
    const DAY: u32 = 17_280; // ledgers
    let t = T::new();
    let ch = t.open(USDC);
    let record = Key::Channel(t.account.clone(), ch.clone());
    let spend = Key::Spend(t.account.clone(), t.agent_rule);
    let provider_spend = Key::ProviderSpend(t.account.clone(), t.agent_rule, t.provider.clone());
    assert_eq!(t.ttl(&record), 30 * DAY);
    assert_eq!(t.ttl(&spend), 30 * DAY);
    assert_eq!(t.ttl(&provider_spend), 30 * DAY);
    assert_eq!(
        t.ttl(&Key::Params(t.account.clone(), t.agent_rule)),
        90 * DAY
    );

    // A day later the counters are written again but not renewed: 29 days are left.
    t.e.ledger()
        .set_sequence_number(t.e.ledger().sequence() + DAY);
    t.top_up(&ch, USDC);
    assert_eq!(t.ttl(&spend), 29 * DAY);
    assert_eq!(t.ttl(&record), 29 * DAY);
}

/// Direct payments renew nothing (they must add no rent to the transfer), while `open` and
/// `top_up` renew the channel record and the day counter, and owner setters the params.
/// Ledgers 24 and 48 days in are opens, which renew the day counter only (the params still
/// have more than 30 days); at day 72 both are under their renewal threshold, and a merchant
/// payment leaves both as they are.
#[test]
fn a_direct_payment_extends_no_ttl() {
    use crate::guard::Key;
    const DAY: u32 = 17_280; // ledgers
    let t = T::new();
    let spend = Key::Spend(t.account.clone(), t.agent_rule);
    let params = Key::Params(t.account.clone(), t.agent_rule);
    for day in [24u64, 48] {
        t.e.ledger().set_sequence_number(1_000 + day as u32 * DAY);
        t.e.ledger()
            .set_timestamp(START_TS + day * crate::guard::DAY);
        t.open(USDC);
    }
    t.e.ledger().set_sequence_number(1_000 + 72 * DAY);
    t.e.ledger()
        .set_timestamp(START_TS + 72 * crate::guard::DAY);
    assert_eq!(t.ttl(&spend), 6 * DAY);
    assert_eq!(t.ttl(&params), 18 * DAY);
    t.agent_transfer(&t.merchant, USDC);
    assert_eq!(t.balance(&t.merchant), USDC);
    assert_eq!(t.guard.spent_today(&t.agent_rule, &t.account), USDC);
    assert_eq!(t.ttl(&spend), 6 * DAY);
    assert_eq!(t.ttl(&params), 18 * DAY);

    // A channel operation renews both.
    t.open(USDC);
    assert_eq!(t.ttl(&spend), 30 * DAY);
    assert_eq!(t.ttl(&params), 90 * DAY);
}

/// `top_up` renews the channel record too, so a channel in use does not expire.
#[test]
fn a_top_up_renews_its_channel_record() {
    use crate::guard::Key;
    const DAY: u32 = 17_280; // ledgers
    let t = T::new();
    let ch = t.open(USDC);
    let record = Key::Channel(t.account.clone(), ch.clone());
    t.e.ledger().set_sequence_number(1_000 + 24 * DAY);
    t.e.ledger()
        .set_timestamp(START_TS + 24 * crate::guard::DAY);
    assert_eq!(t.ttl(&record), 6 * DAY);
    t.top_up(&ch, USDC);
    assert_eq!(t.ttl(&record), 30 * DAY);
}

/// Anyone can keep a merchant-only agent's entries alive, with no signature: `keep_alive`
/// renews the params and the freeze flag to 90 days and the day counter to 30.
#[test]
fn keep_alive_renews_params_freeze_and_day_counter_for_anyone() {
    use crate::guard::Key;
    use crate::GuardError;
    const DAY: u32 = 17_280; // ledgers
    let t = T::new();
    t.owner_freezes(true);
    t.e.ledger().set_sequence_number(1_000 + 20 * DAY);
    let (params, frozen, spend) = (
        Key::Params(t.account.clone(), t.agent_rule),
        Key::Frozen(t.account.clone(), t.agent_rule),
        Key::Spend(t.account.clone(), t.agent_rule),
    );
    assert_eq!(t.ttl(&params), 70 * DAY);
    assert_eq!(t.ttl(&frozen), 70 * DAY);
    assert_eq!(t.ttl(&spend), 10 * DAY);

    t.e.set_auths(&[]); // no signature at all
    t.guard.keep_alive(&t.account, &t.agent_rule);
    assert_eq!(t.ttl(&params), 90 * DAY);
    assert_eq!(t.ttl(&frozen), 90 * DAY);
    assert_eq!(t.ttl(&spend), 30 * DAY);
    assert!(t.guard.frozen(&t.agent_rule, &t.account));

    assert_eq!(
        t.guard.try_keep_alive(&t.mallory, &t.agent_rule),
        Err(Ok(GuardError::NotInstalled.into()))
    );
}

// --------------------------------------- the owner's `execute` route (audit check 3)

impl T {
    /// `signer` asks the account to call `guard.<name>(args)` through `execute`.
    fn try_execute_on_guard(&self, signer: &Signer, rule: u32, name: &str, args: Vec<Val>) -> bool {
        let e = &self.e;
        let target_fn = soroban_sdk::Symbol::new(e, name);
        self.authorize(
            signer,
            rule,
            call(
                &self.account,
                "execute",
                &[
                    sv(e, self.guard.address.clone()),
                    sv(e, target_fn.clone()),
                    sv(e, args.clone()),
                ],
                &[],
            ),
        );
        self.account_client
            .try_execute(&self.guard.address, &target_fn, &args)
            .is_ok()
    }
}

/// `execute` makes the account the direct caller of the guard, so the setter's
/// `require_auth` is met without a new signature. Only the `execute` call itself is
/// authorized, and the agent rule's policy refuses it; the owner's rule allows it.
#[test]
fn the_agent_cannot_unfreeze_itself_through_execute_but_the_owner_can() {
    let t = T::new();
    let e = &t.e;
    t.owner_freezes(true);
    let unfreeze: Vec<Val> = vec![
        e,
        false.into_val(e),
        t.agent_rule.into_val(e),
        t.account.into_val(e),
    ];
    assert!(!t.try_execute_on_guard(&t.agent, t.agent_rule, "set_frozen", unfreeze.clone()));
    assert!(t.guard.frozen(&t.agent_rule, &t.account));

    let merchants: Vec<Val> = vec![
        e,
        vec![e, t.mallory.clone()].into_val(e),
        LIMIT.into_val(e),
        t.agent_rule.into_val(e),
        t.account.into_val(e),
    ];
    assert!(!t.try_execute_on_guard(&t.agent, t.agent_rule, "set_merchants", merchants));
    let terms: Vec<Val> = vec![
        e,
        t.factory.into_val(e),
        t.token.address.into_val(e),
        u32::MAX.into_val(e),
        t.agent_rule.into_val(e),
        t.account.into_val(e),
    ];
    assert!(!t.try_execute_on_guard(&t.agent, t.agent_rule, "set_terms", terms));
    assert_eq!(t.guard.params(&t.agent_rule, &t.account), t.params);

    assert!(t.try_execute_on_guard(&t.owner, 0, "set_frozen", unfreeze));
    assert!(!t.guard.frozen(&t.agent_rule, &t.account));
    t.open(USDC);
}

/// The refusal comes from the agent rule's policy: `account.execute` is not a call it admits.
#[test]
#[should_panic(expected = "Error(Contract, #4109)")] // UnknownChannel: not a channel it opened
fn attack_agent_unfreezes_itself_through_execute() {
    let t = T::new();
    let e = &t.e;
    t.owner_freezes(true);
    let args: Vec<Val> = vec![
        e,
        false.into_val(e),
        t.agent_rule.into_val(e),
        t.account.into_val(e),
    ];
    let target_fn = soroban_sdk::Symbol::new(e, "set_frozen");
    t.authorize(
        &t.agent,
        t.agent_rule,
        call(
            &t.account,
            "execute",
            &[
                sv(e, t.guard.address.clone()),
                sv(e, target_fn.clone()),
                sv(e, args.clone()),
            ],
            &[],
        ),
    );
    t.account_client
        .execute(&t.guard.address, &target_fn, &args);
}

// ------------------------------- a second guarded rule on Pepe's account (audit check 4)

impl T {
    /// `signer` pays the merchant under `rule`, with `extra` hidden under the transfer.
    fn pay_hiding(&self, signer: &Signer, rule: u32, extra: SorobanAuthorizedInvocation) {
        let e = &self.e;
        self.authorize(
            signer,
            rule,
            call(
                &self.token.address,
                "transfer",
                &[
                    sv(e, self.account.clone()),
                    sv(e, self.merchant.clone()),
                    sv(e, 1i128),
                ],
                &[extra],
            ),
        );
        self.token.transfer(&self.account, &self.merchant, &1);
    }
}

/// The rule the owner attaches later is leashed like the first: its own budget, its own
/// channels, no payment outside the merchants, and the install published.
#[test]
fn a_guard_attached_to_a_new_rule_leashes_it_with_its_own_budget() {
    use crate::guard::GuardInstalled;
    let t = T::new();
    t.open(4 * USDC);
    let (agent2, rule2) = t.owner_adds_agent_rule(3);
    assert_eq!(
        t.guard_events(),
        [t.as_event(GuardInstalled {
            smart_account: t.account.clone(),
            context_rule_id: rule2,
            params: t.params.clone(),
        })]
    );
    assert_eq!(t.guard.params(&rule2, &t.account), t.params);
    assert_eq!(t.guard.spent_today(&rule2, &t.account), 0);

    let (token, provider, key) = (
        t.token.address.clone(),
        t.provider.clone(),
        t.commitment_key.clone(),
    );
    let ch = t
        .try_open_by(&agent2, rule2, &token, &provider, 4 * USDC, 10, &key)
        .unwrap();
    assert_eq!(t.balance(&ch), 4 * USDC);
    assert_eq!(
        t.guard.channel_info(&t.account, &ch).unwrap().rule_id,
        rule2
    );
    assert_eq!(t.guard.spent_today(&t.agent_rule, &t.account), 4 * USDC);
    assert_eq!(t.guard.spent_today(&rule2, &t.account), 4 * USDC);

    // Over its own budget, to a stranger, or over the wait: refused.
    assert!(t
        .try_open_by(&agent2, rule2, &token, &provider, 2 * USDC, 10, &key)
        .is_err());
    assert!(t
        .try_open_by(&agent2, rule2, &token, &t.mallory.clone(), USDC, 10, &key)
        .is_err());
    let e = &t.e;
    t.authorize(
        &agent2,
        rule2,
        call(
            &token,
            "transfer",
            &[
                sv(e, t.account.clone()),
                sv(e, t.mallory.clone()),
                sv(e, USDC),
            ],
            &[],
        ),
    );
    assert!(t.token.try_transfer(&t.account, &t.mallory, &USDC).is_err());
    assert_eq!(t.balance(&t.mallory), 0);
    assert_eq!(t.guard.spent_today(&rule2, &t.account), 4 * USDC);
}

/// F1 of the review: Pepe's account settles approvals for every rule that carries the guard,
/// not only the agent rule of its constructor. The second agent hides an armed `open` under a
/// merchant payment; the hiding call is refused whole.
#[test]
#[should_panic(expected = "Error(Contract, #4110)")] // UnexpectedTransfer (assert_settled)
fn attack_second_guarded_rule_hides_an_open_on_pepes_account() {
    let t = T::new();
    let (agent2, rule2) = t.owner_adds_agent_rule(3);
    let salt = t.next_salt();
    t.pay_hiding(
        &agent2,
        rule2,
        t.hidden_open_armed(&salt, &t.provider, 3 * USDC),
    );
}

/// After that refusal nothing is pending: the parked transfer is refused, nothing moved, and
/// the first agent's honest open in the same ledger works (one pending approval per account
/// could otherwise block the other rule until the ledger ends).
#[test]
fn a_second_rules_refused_hidden_open_parks_nothing_and_blocks_nobody() {
    let t = T::new();
    let (agent2, rule2) = t.owner_adds_agent_rule(3);
    let salt = t.next_salt();
    let parked = t.guard.channel_address(&t.factory, &t.account, &salt);
    let before = t.balance(&t.account);
    let e = &t.e;
    t.authorize(
        &agent2,
        rule2,
        call(
            &t.token.address,
            "transfer",
            &[
                sv(e, t.account.clone()),
                sv(e, t.merchant.clone()),
                sv(e, 1i128),
            ],
            &[t.hidden_open_armed(&salt, &t.provider, 3 * USDC)],
        ),
    );
    assert!(t.token.try_transfer(&t.account, &t.merchant, &1).is_err());
    t.authorize(
        &agent2,
        rule2,
        call(
            &t.token.address,
            "transfer",
            &[
                sv(e, t.account.clone()),
                sv(e, parked.clone()),
                sv(e, 3 * USDC),
            ],
            &[],
        ),
    );
    assert!(t
        .token
        .try_transfer(&t.account, &parked, &(3 * USDC))
        .is_err());
    assert_eq!(t.balance(&parked), 0);
    assert_eq!(t.balance(&t.account), before);
    assert_eq!(t.guard.channel_info(&t.account, &parked), None);
    assert_eq!(t.guard.spent_today(&rule2, &t.account), 0);

    let ch = t.open(USDC); // same ledger
    assert_eq!(t.balance(&ch), USDC);
}

#[test]
#[should_panic(expected = "Error(Contract, #4109)")] // UnknownChannel
fn attack_second_agent_closes_a_channel_of_the_first() {
    let t = T::new();
    let ch = t.open(USDC);
    let (agent2, rule2) = t.owner_adds_agent_rule(3);
    t.authorize(&agent2, rule2, call(&ch, "close_start", &[], &[]));
    channel::Client::new(&t.e, &ch).close_start();
}

#[test]
#[should_panic(expected = "Error(Contract, #4109)")] // UnknownChannel
fn attack_second_agent_refunds_a_channel_of_the_first() {
    let t = T::new();
    let ch = t.open(USDC);
    let c = channel::Client::new(&t.e, &ch);
    t.authorize(&t.agent, t.agent_rule, call(&ch, "close_start", &[], &[]));
    c.close_start();
    t.e.ledger()
        .set_sequence_number(t.e.ledger().sequence() + 11);
    let (agent2, rule2) = t.owner_adds_agent_rule(3);
    t.authorize(&agent2, rule2, call(&ch, "refund", &[], &[]));
    c.refund();
}

/// An approval belongs to the rule that wrote it: the first rule's `open`, its constructor
/// checked under the second rule, is refused.
#[test]
#[should_panic(expected = "Error(Contract, #4110)")] // UnexpectedTransfer
fn attack_second_agent_arms_the_first_agents_approval() {
    let t = T::new();
    let (agent2, rule2) = t.owner_adds_agent_rule(3);
    let salt = t.next_salt();
    let (token, provider, key) = (
        t.token.address.clone(),
        t.provider.clone(),
        t.commitment_key.clone(),
    );
    t.authorize_with(
        &[&t.agent, &agent2],
        &[t.agent_rule, rule2, t.agent_rule],
        t.open_tree(&salt, &token, &provider, USDC, 10, &key),
    );
    channel_factory::Client::new(&t.e, &t.factory)
        .open(&salt, &token, &t.account, &key, &provider, &USDC, &10);
}

// ------------------------------------ seeded random sequence with real auth (audit check 2)

/// xorshift64*: deterministic, no dependency.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    fn pick<'a, X>(&mut self, xs: &'a [X]) -> &'a X {
        &xs[self.below(xs.len() as u64) as usize]
    }
    /// 0.25 to 1.5 USDC in steps of 0.25, sometimes 0.
    fn amount(&mut self) -> i128 {
        if self.below(25) == 0 {
            0
        } else {
            (1 + self.below(6) as i128) * USDC / 4
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Step {
    Open,
    TopUp,
    BareDeposit,
    Pay,
    CloseStart,
    Refund,
    HiddenOpen,
    Freeze,
    SetProviders,
    SetMerchants,
    SetDailyLimit,
    RotateKey,
    TimeJump,
    Wait,
}

/// Each step with its weight: mostly agent steps, the owner now and then.
const STEPS: [(Step, u64); 14] = [
    (Step::Open, 5),
    (Step::TopUp, 4),
    (Step::BareDeposit, 1),
    (Step::Pay, 6),
    (Step::CloseStart, 2),
    (Step::Refund, 2),
    (Step::HiddenOpen, 1),
    (Step::Freeze, 3),
    (Step::SetProviders, 1),
    (Step::SetMerchants, 1),
    (Step::SetDailyLimit, 1),
    (Step::RotateKey, 1),
    (Step::TimeJump, 2),
    (Step::Wait, 2),
];

fn pick_step(rng: &mut Rng) -> Step {
    let total: u64 = STEPS.iter().map(|(_, w)| w).sum();
    let mut r = rng.below(total);
    for (step, w) in STEPS {
        if r < w {
            return step;
        }
        r -= w;
    }
    unreachable!()
}

impl T {
    /// The owner calls a guard setter through rule 0, with real auth. True if it went through.
    fn owner_try(&self, name: &str, args: &[ScVal], run: impl FnOnce() -> bool) -> bool {
        self.authorize(&self.owner, 0, call(&self.guard.address, name, args, &[]));
        run()
    }

    /// The agent's bare `token.transfer(account, to, amount)`. True if it went through.
    fn agent_try_transfer(&self, to: &Address, amount: i128) -> bool {
        let e = &self.e;
        self.authorize(
            &self.agent,
            self.agent_rule,
            call(
                &self.token.address,
                "transfer",
                &[
                    sv(e, self.account.clone()),
                    sv(e, to.clone()),
                    sv(e, amount),
                ],
                &[],
            ),
        );
        self.token.try_transfer(&self.account, to, &amount).is_ok()
    }

    fn agent_try_channel(&self, ch: &Address, name: &str) -> bool {
        self.authorize(&self.agent, self.agent_rule, call(ch, name, &[], &[]));
        let c = channel::Client::new(&self.e, ch);
        match name {
            "close_start" => c.try_close_start().is_ok(),
            _ => c.try_refund().is_ok(),
        }
    }
}

/// A few hundred random steps from a fixed seed, every one with real authorization entries:
/// agent opens, top-ups, bare deposits, direct payments, closes, refunds and hidden opens; the
/// owner's freeze, provider, merchant, limit and key changes; time jumps across UTC midnight.
/// After every step:
///
/// * what the agent moved out today is at most the daily limit, and equals `spent_today`;
/// * money reaches only channels this rule opened, to a provider approved at that moment and
///   for the key pinned at that moment, or approved merchants, at most `max_payment` each;
/// * nothing leaves while frozen;
/// * a refused step changes no balance, and owner steps move no money.
///
/// Set `LOM_SEQ_SEED` to run another seed.
#[test]
fn a_seeded_random_sequence_keeps_every_invariant() {
    let seed = std::env::var("LOM_SEQ_SEED")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0x005E_ED0F_1EA5_u64);
    let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
    let t = T::new();
    let e = &t.e;
    let (p2, p3, m2, stranger) = (
        Address::generate(e),
        Address::generate(e),
        Address::generate(e),
        t.mallory.clone(),
    );
    let provider_pool = [t.provider.clone(), p2.clone(), p3.clone()];
    let merchant_pool = [t.merchant.clone(), m2.clone(), t.provider.clone()];
    let keys = [t.commitment_key.clone(), BytesN::from_array(e, &[7; 32])];

    // Everything whose balance is watched; channels and parked addresses are added as they appear.
    let mut watched: std::vec::Vec<Address> = std::vec![
        t.account.clone(),
        t.provider.clone(),
        p2.clone(),
        p3.clone(),
        t.merchant.clone(),
        m2.clone(),
        stranger.clone(),
    ];
    let mut channels: std::vec::Vec<Address> = std::vec::Vec::new();
    let mut counts: std::collections::BTreeMap<(Step, bool), u32> = Default::default();
    let mut day = e.ledger().timestamp() / crate::guard::DAY;
    let mut out_today: i128 = 0;
    let mut midnights = 0;
    let mut refused_while_frozen = 0;

    for _ in 0..400 {
        let step = pick_step(&mut rng);
        e.ledger().set_sequence_number(e.ledger().sequence() + 1);
        let p = t.guard.params(&t.agent_rule, &t.account);
        let frozen = t.guard.frozen(&t.agent_rule, &t.account);
        let before: std::vec::Vec<i128> = watched.iter().map(|a| t.balance(a)).collect();

        let ok = match step {
            Step::Open => {
                let to = rng.pick(&provider_pool).clone();
                let key = if rng.below(5) == 0 {
                    rng.pick(&keys).clone()
                } else {
                    p.commitment_key.clone()
                };
                let wait = if rng.below(10) == 0 { MAX_WAIT + 1 } else { 10 };
                // The address of the salt `try_open_by` is about to take.
                let ch = {
                    let salt = t.next_salt();
                    t.salt.set(t.salt.get() - 1);
                    t.guard.channel_address(&t.factory, &t.account, &salt)
                };
                watched.push(ch.clone());
                let r = t.try_open_by(
                    &t.agent,
                    t.agent_rule,
                    &t.token.address,
                    &to,
                    rng.amount(),
                    wait,
                    &key,
                );
                if r.is_ok() {
                    channels.push(ch);
                }
                r.is_ok()
            }
            Step::TopUp | Step::BareDeposit | Step::CloseStart | Step::Refund
                if channels.is_empty() =>
            {
                continue;
            }
            Step::TopUp => {
                let ch = rng.pick(&channels).clone();
                let amount = rng.amount();
                t.authorize(&t.agent, t.agent_rule, t.top_up_tree(&ch, amount));
                channel::Client::new(e, &ch).try_top_up(&amount).is_ok()
            }
            Step::BareDeposit => {
                let ch = rng.pick(&channels).clone();
                t.agent_try_transfer(&ch, rng.amount())
            }
            Step::Pay => {
                let to = match rng.below(6) {
                    0 if !channels.is_empty() => rng.pick(&channels).clone(),
                    1 => stranger.clone(),
                    _ => rng.pick(&merchant_pool).clone(),
                };
                // Up to 3 USDC, so some payments are over `max_payment`.
                let amount = rng.amount() * (1 + rng.below(2) as i128);
                t.agent_try_transfer(&to, amount)
            }
            Step::CloseStart => t.agent_try_channel(&rng.pick(&channels).clone(), "close_start"),
            Step::Refund => t.agent_try_channel(&rng.pick(&channels).clone(), "refund"),
            Step::HiddenOpen => {
                // Hide an armed open under a merchant payment, then try to park money there.
                let salt = t.next_salt();
                let parked = t.guard.channel_address(&t.factory, &t.account, &salt);
                watched.push(parked.clone());
                let amount = USDC;
                let hidden = t.hidden_open_armed(&salt, &t.provider, amount);
                t.authorize(
                    &t.agent,
                    t.agent_rule,
                    call(
                        &t.token.address,
                        "transfer",
                        &[
                            sv(e, t.account.clone()),
                            sv(e, t.merchant.clone()),
                            sv(e, 1i128),
                        ],
                        &[hidden],
                    ),
                );
                let hid = t.token.try_transfer(&t.account, &t.merchant, &1).is_ok();
                assert!(!hid, "a hidden open went through");
                let parked_ok = t.agent_try_transfer(&parked, amount);
                assert!(!parked_ok, "money was parked at {parked:?}");
                false
            }
            Step::Freeze => {
                // Unfreeze at once; freeze one time in three, so the agent is frozen about a
                // quarter of the time.
                if !frozen && rng.below(3) != 0 {
                    continue;
                }
                let to = !frozen;
                t.owner_try(
                    "set_frozen",
                    &[sv(e, to), sv(e, t.agent_rule), sv(e, t.account.clone())],
                    || {
                        t.guard
                            .try_set_frozen(&to, &t.agent_rule, &t.account)
                            .is_ok()
                    },
                )
            }
            Step::SetProviders => {
                let mut list = Vec::new(e);
                for a in provider_pool.iter() {
                    if rng.below(3) != 0 {
                        list.push_back(a.clone());
                    }
                }
                t.owner_try(
                    "set_providers",
                    &[
                        sv(e, list.clone()),
                        sv(e, t.agent_rule),
                        sv(e, t.account.clone()),
                    ],
                    || {
                        t.guard
                            .try_set_providers(&list, &t.agent_rule, &t.account)
                            .is_ok()
                    },
                )
            }
            Step::SetMerchants => {
                let mut list = Vec::new(e);
                for a in merchant_pool.iter() {
                    if rng.below(3) != 0 {
                        list.push_back(a.clone());
                    }
                }
                let max = rng.below(7) as i128 * USDC / 4;
                t.owner_try(
                    "set_merchants",
                    &[
                        sv(e, list.clone()),
                        sv(e, max),
                        sv(e, t.agent_rule),
                        sv(e, t.account.clone()),
                    ],
                    || {
                        t.guard
                            .try_set_merchants(&list, &max, &t.agent_rule, &t.account)
                            .is_ok()
                    },
                )
            }
            Step::SetDailyLimit => {
                let limit = (2 + rng.below(7) as i128) * USDC;
                t.owner_try(
                    "set_daily_limit",
                    &[sv(e, limit), sv(e, t.agent_rule), sv(e, t.account.clone())],
                    || {
                        t.guard
                            .try_set_daily_limit(&limit, &t.agent_rule, &t.account)
                            .is_ok()
                    },
                )
            }
            Step::RotateKey => {
                let key = if p.commitment_key == keys[0] {
                    keys[1].clone()
                } else {
                    keys[0].clone()
                };
                t.owner_try(
                    "set_commitment_key",
                    &[
                        sv(e, key.clone()),
                        sv(e, t.agent_rule),
                        sv(e, t.account.clone()),
                    ],
                    || {
                        t.guard
                            .try_set_commitment_key(&key, &t.agent_rule, &t.account)
                            .is_ok()
                    },
                )
            }
            Step::TimeJump => {
                let secs = 600 + rng.below(10 * 3600);
                e.ledger().set_timestamp(e.ledger().timestamp() + secs);
                true
            }
            Step::Wait => {
                e.ledger().set_sequence_number(e.ledger().sequence() + 11);
                true
            }
        };
        *counts.entry((step, ok)).or_default() += 1;
        if frozen && matches!(step, Step::Open | Step::TopUp | Step::Pay) {
            refused_while_frozen += 1;
        }

        // The UTC day may have changed.
        let now = e.ledger().timestamp() / crate::guard::DAY;
        if now != day {
            day = now;
            out_today = 0;
            midnights += 1;
        }

        let after: std::vec::Vec<i128> = watched.iter().map(|a| t.balance(a)).collect();
        let owner_step = matches!(
            step,
            Step::Freeze
                | Step::SetProviders
                | Step::SetMerchants
                | Step::SetDailyLimit
                | Step::RotateKey
                | Step::TimeJump
                | Step::Wait
        );
        if !ok || owner_step {
            assert_eq!(
                before,
                after[..before.len()],
                "{step:?} (ok: {ok}) moved money"
            );
        }
        for (i, who) in watched.iter().enumerate() {
            let (b, a) = (*before.get(i).unwrap_or(&0), after[i]);
            if a <= b || *who == t.account {
                continue;
            }
            assert!(!frozen, "{step:?}: money reached {who:?} while frozen");
            if let Some(info) = t.guard.channel_info(&t.account, who) {
                assert!(
                    matches!(step, Step::Open | Step::TopUp),
                    "{step:?} paid a channel"
                );
                assert_eq!(info.rule_id, t.agent_rule);
                assert!(
                    p.providers.contains(&info.provider),
                    "{step:?}: unapproved provider"
                );
                assert_eq!(info.commitment_key, p.commitment_key, "{step:?}: stale key");
            } else {
                assert_eq!(step, Step::Pay, "{step:?} paid {who:?}");
                assert!(p.merchants.contains(who), "paid a non-merchant {who:?}");
                assert!(a - b <= p.max_payment, "payment over max_payment");
            }
        }
        let out = before[0] - after[0];
        if out > 0 {
            assert!(!frozen, "{step:?}: money left while frozen");
            out_today += out;
            assert!(
                out_today <= p.daily_limit,
                "{out_today} over {}",
                p.daily_limit
            );
        }
        assert_eq!(t.guard.spent_today(&t.agent_rule, &t.account), out_today);
    }

    // The run exercised what it claims to.
    let n = |step: Step, ok: bool| counts.get(&(step, ok)).copied().unwrap_or(0);
    std::println!(
        "seed {seed:#x}: {midnights} midnights, {refused_while_frozen} agent steps while frozen, {counts:?}"
    );
    for step in [
        Step::Open,
        Step::TopUp,
        Step::Pay,
        Step::CloseStart,
        Step::Refund,
    ] {
        assert!(n(step, true) >= 1, "no successful {step:?}");
    }
    for step in [
        Step::Open,
        Step::TopUp,
        Step::Pay,
        Step::BareDeposit,
        Step::HiddenOpen,
    ] {
        assert!(n(step, false) >= 1, "no refused {step:?}");
    }
    assert_eq!(n(Step::BareDeposit, true), 0);
    assert!(midnights >= 2);
    assert!(refused_while_frozen >= 1);
}

// Later attacks, in their own files.
#[path = "test_attacks.rs"]
mod attacks;
#[path = "test_model.rs"]
mod model;
