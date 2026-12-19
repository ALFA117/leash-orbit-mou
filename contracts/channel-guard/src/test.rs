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
    salt: Cell<u8>,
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

    fn next_salt(&self) -> BytesN<32> {
        self.salt.set(self.salt.get() + 1);
        BytesN::from_array(&self.e, &[self.salt.get(); 32])
    }

    /// The agent opens a channel to `to` funded with `amount`, through the agent rule.
    fn open_with(&self, token: &Address, to: &Address, amount: i128, wait: u32) -> Address {
        let e = &self.e;
        let salt = self.next_salt();
        let ch = self
            .guard
            .channel_address(&self.factory, &self.account, &salt);
        let ctor_args = [
            sv(e, token.clone()),
            sv(e, self.account.clone()),
            sv(e, self.commitment_key.clone()),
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
        self.authorize(
            &self.agent,
            self.agent_rule,
            call(&self.factory, "open", &open_args, &[ctor]),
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
