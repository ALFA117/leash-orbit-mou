//! # channel-guard
//!
//! A policy for OpenZeppelin smart accounts (`stellar-accounts` 0.8) that puts
//! an AI agent on a leash while it pays through one-way payment channels, or
//! directly to merchants the owner approved.
//!
//! The agent's signer lives in a context rule whose only policy is this one.
//! The policy admits exactly these operations and rejects everything else:
//!
//! 1. `factory.open(salt, token, from, commitment_key, to, amount, wait)` when
//!    the factory and token are the configured ones, `from` is the smart
//!    account, `commitment_key` is the voucher key the owner pinned, `to` is an
//!    approved provider, `amount` fits in today's budgets and `wait` is at most
//!    the configured maximum. The address of the channel the factory is about
//!    to deploy is computed here and recorded with its provider, voucher key,
//!    salt and rule ([`ChannelInfo`]), and the deposit is expected next.
//! 2. `channel.__constructor(..)` only for the channel expected by step 1.
//! 3. `channel.top_up(amount)` on a channel this rule opened, within today's
//!    budgets, while its provider is still approved and its voucher key is
//!    still the pinned one.
//! 4. `token.transfer(account, channel, amount)` only into the channel and for
//!    the exact amount expected by step 1 or 3. The provider and the voucher
//!    key are checked again here.
//! 5. `channel.close_start()` / `channel.refund()` on a channel this rule
//!    opened: funds can only flow back to the smart account.
//! 6. `token.transfer(account, merchant, amount)` to an approved merchant, up
//!    to `max_payment` per payment, within today's budget. The guard publishes
//!    no event, creates no storage entry and extends no TTL on this path, so
//!    it adds no event and no rent to the transfer (x402 "exact"). The
//!    account's own `__check_auth` may still renew the account's entries.
//!    [`keep_alive`] renews the rule's entries for a merchant-only agent.
//!
//! While the owner has frozen the rule (`set_frozen`), steps 1, 3, 4 and 6 are
//! refused and only step 5 works, so money can leave channels but not the account.
//!
//! ## Budgets
//!
//! Steps 1, 3 and 6 charge the rule's daily limit; steps 1 and 3 also charge
//! the provider's own daily limit when the owner set one (`set_provider_limit`).
//! Direct payments do not count against provider limits. The window is the
//! UTC calendar day (`timestamp / 86400`), not a rolling 24 hours: around
//! midnight UTC up to twice the daily limit can leave within seconds.
//!
//! ## Approvals
//!
//! `__check_auth` hands the policy every call of the signed tree, including
//! calls the transaction never makes. Steps 1 and 3 therefore write an
//! approval that step 4 consumes, and it is valid only in the ledger that
//! wrote it. Approvals, channels and day counters are kept per smart account,
//! and every use checks the rule id that wrote them. There is one pending
//! approval per account, not per rule. Pepe's account
//! (`contracts/pepe-account`) also calls [`assert_settled`] at the end of its
//! `__check_auth` whenever a rule that carries this guard signed, so there an
//! approval must be used in the same signed tree that wrote it. A wallet that
//! does not make that call keeps the weaker per-ledger guarantee, and there one
//! rule's pending approval also blocks the other rules' channel operations
//! until the ledger ends; see `docs/USE-CHANNEL-GUARD.md`.
//!
//! ## Errors
//!
//! | Code | [`GuardError`] | Meaning |
//! |---|---|---|
//! | 4100 | `NotInstalled` | the rule has no channel-guard parameters |
//! | 4101 | `AlreadyInstalled` | the rule already has them |
//! | 4102 | `NotAllowed` | the call is not one the policy admits |
//! | 4103 | `NoSigner` | no signer of the rule authenticated |
//! | 4104 | `ProviderNotApproved` | the provider is not on the list, or was removed |
//! | 4105 | `BudgetExceeded` | over the rule's daily limit |
//! | 4106 | `InvalidAmount` | zero or negative amount |
//! | 4107 | `WrongChannelTerms` | wrong token or funder in `open` |
//! | 4108 | `WaitTooLong` | refund wait over the maximum |
//! | 4109 | `UnknownChannel` | not a channel this rule opened |
//! | 4110 | `UnexpectedTransfer` | a deposit or constructor no approval announced, or an approval left pending |
//! | 4111 | `InvalidParams` | a limit, list or term is invalid |
//! | 4112 | `ProviderBudgetExceeded` | over this provider's daily limit |
//! | 4113 | `ChannelExists` | this salt already produced a channel |
//! | 4114 | `Frozen` | the owner froze the agent |
//! | 4115 | `CommitmentKeyNotApproved` | the channel's voucher key is not the pinned one |
//! | 4116 | `MerchantNotApproved` | a direct payment to an address that is not an approved merchant |
//! | 4117 | `PaymentTooLarge` | a direct payment over `max_payment`, or direct payments are off |
//!
//! Why the existing policies are not enough: a recipient allowlist cannot
//! cover a payment channel, because every session deploys a new channel
//! contract whose address cannot be listed in advance. This policy approves
//! the provider at `open` time and derives the channel address on-chain.
use soroban_sdk::{
    auth::{Context, ContractContext},
    contracterror, contractevent, contracttype, panic_with_error,
    xdr::ToXdr,
    Address, BytesN, Env, Symbol, TryFromVal, Val, Vec,
};
use stellar_accounts::smart_account::{ContextRule, Signer};

/// Seconds in the budget window. The window is the UTC calendar day, not a rolling 24 hours.
pub const DAY: u64 = 86_400;
/// Maximum approved providers per rule.
pub const MAX_PROVIDERS: u32 = 20;
/// Maximum approved merchants per rule.
pub const MAX_MERCHANTS: u32 = 20;

/// Ledgers in a day, at 5 seconds per ledger.
const LEDGERS_PER_DAY: u32 = 17_280;

// Storage lifetimes. An entry that outlives its TTL is archived, not lost: since Protocol 23,
// archived persistent entries are restored automatically when a transaction accesses them (the
// transaction pays for the restore). So records that are written often get a short lifetime and
// are extended only when it runs low, instead of paying 90 days of rent on every open.

/// Owner settings (`Params`, provider limits, the freeze flag): 90 days, renewed below 30 by
/// channel operations and setters, never by direct payments.
const SETTINGS_TTL_EXTEND: u32 = 90 * LEDGERS_PER_DAY;
const SETTINGS_TTL_THRESHOLD: u32 = 30 * LEDGERS_PER_DAY;
/// Channel records and day counters: 30 days, renewed only below 7, by `open` and `top_up`
/// (never by direct payments, `close_start` or `refund`).
const RECORD_TTL_EXTEND: u32 = 30 * LEDGERS_PER_DAY;
const RECORD_TTL_THRESHOLD: u32 = 7 * LEDGERS_PER_DAY;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum GuardError {
    /// The rule has no channel-guard parameters.
    NotInstalled = 4100,
    /// The rule already has channel-guard parameters.
    AlreadyInstalled = 4101,
    /// The operation is not one of the five the policy admits.
    NotAllowed = 4102,
    /// No signer of the rule authenticated.
    NoSigner = 4103,
    /// The channel's `to` is not an approved provider.
    ProviderNotApproved = 4104,
    /// The deposit would exceed today's budget.
    BudgetExceeded = 4105,
    /// Amount is zero or negative.
    InvalidAmount = 4106,
    /// Wrong factory, token or funder in `open`.
    WrongChannelTerms = 4107,
    /// Refund waiting period longer than allowed.
    WaitTooLong = 4108,
    /// The channel is not one this rule opened.
    UnknownChannel = 4109,
    /// A deposit or constructor that no approval announced, a second approval while one is
    /// pending, or (from [`assert_settled`]) an approval left pending.
    UnexpectedTransfer = 4110,
    /// A limit, list or term is invalid.
    InvalidParams = 4111,
    /// The deposit would exceed today's limit for this provider.
    ProviderBudgetExceeded = 4112,
    /// This salt already produced a channel.
    ChannelExists = 4113,
    /// The owner froze the agent: no money goes into channels until it unfreezes.
    Frozen = 4114,
    /// The channel's voucher key is not the one the owner pinned.
    CommitmentKeyNotApproved = 4115,
    /// A direct payment to an address that is not an approved merchant.
    MerchantNotApproved = 4116,
    /// A direct payment above `max_payment`, or direct payments are off (`max_payment` 0).
    PaymentTooLarge = 4117,
}

/// Install parameters, set by the human owner.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuardParams {
    /// The one-way-channel factory the agent must use.
    pub factory: Address,
    /// The token (e.g. USDC SAC) channels must be funded in.
    pub token: Address,
    /// Providers the agent may open channels with.
    pub providers: Vec<Address>,
    /// The only key that may sign vouchers for the agent's channels (ed25519 public key).
    /// Kept apart from the agent's signing key, so a stolen agent key alone cannot open a
    /// channel whose vouchers the thief could sign.
    pub commitment_key: BytesN<32>,
    /// Maximum total deposited into channels per UTC day, in token base units.
    pub daily_limit: i128,
    /// Maximum `refund_waiting_period` (ledgers) the agent may accept.
    pub max_refund_wait: u32,
    /// Addresses the agent may pay directly with `token.transfer` (for example x402 "exact"
    /// payments), at most [`MAX_MERCHANTS`]. Channels never go to them unless they are also
    /// providers.
    pub merchants: Vec<Address>,
    /// Largest single direct payment, in token base units, at most `daily_limit`.
    /// 0 turns direct payments off.
    pub max_payment: i128,
}

/// Spend tracking for the current day.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DaySpend {
    pub day: u64,
    pub spent: i128,
}

/// The transfer this transaction is allowed to make next (an approval).
///
/// `__check_auth` receives every call the agent signed, even calls the
/// transaction never makes, so this can be written without ever being used. It
/// is only valid in the ledger that wrote it: an approval cannot be saved for later.
/// One per smart account; Pepe's account refuses a signed tree that leaves it pending.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Expected {
    pub channel: Address,
    pub amount: i128,
    /// True once the channel's constructor (or top_up) context was seen.
    pub armed: bool,
    pub ledger: u32,
    /// The rule whose context wrote it; only contexts of the same rule can use it.
    pub rule_id: u32,
}

/// What the policy recorded about a channel it approved, at `open` time.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelInfo {
    /// The channel's recipient (`to`).
    pub provider: Address,
    /// The voucher key the channel was opened for. It cannot change: the channel stores it.
    pub commitment_key: BytesN<32>,
    /// The salt given to `factory.open`, which fixes the channel's address.
    pub salt: BytesN<32>,
    /// The rule that opened the channel. Only contexts of that rule can use the channel.
    pub rule_id: u32,
}

#[contracttype]
pub enum Key {
    Params(Address, u32),
    Spend(Address, u32),
    /// Every channel the policy approved: (account, channel) -> ChannelInfo.
    Channel(Address, Address),
    Expected(Address),
    /// Owner-set daily cap for one provider: (account, rule, provider) -> i128.
    ProviderLimit(Address, u32, Address),
    /// Today's deposits to one provider: (account, rule, provider) -> DaySpend.
    ProviderSpend(Address, u32, Address),
    /// Present while the owner has frozen the rule.
    Frozen(Address, u32),
}

/// Must match `DeploymentSaltPreimage` in the channel factory.
#[contracttype]
pub struct DeploymentSaltPreimage(pub Address, pub BytesN<32>);

// Events. Every one has the topics [name, smart_account, context_rule_id], so an indexer can
// follow one account and one rule. `ChannelApproved` and `TopUpApproved` mean the budget was
// charged for a deposit, not that money moved: the deposit itself is the token's `transfer`
// event and the channel's own `open` event, in the same transaction.

/// The policy was attached to a rule (`add_context_rule` or `add_policy`).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuardInstalled {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub params: GuardParams,
}

/// The policy was removed from a rule. Only its params are deleted; see [`uninstall`].
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuardUninstalled {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
}

/// An `open` passed every check: today's budgets were charged and the deposit is expected.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelApproved {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub channel: Address,
    pub provider: Address,
    pub amount: i128,
    pub spent_today: i128,
    /// With the factory and the account, fixes the channel's address (see [`channel_address`]).
    pub salt: BytesN<32>,
    pub commitment_key: BytesN<32>,
    /// The channel's refund waiting period, in ledgers.
    pub wait: u32,
}

/// A `top_up` passed every check: today's budgets were charged and the deposit is expected.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TopUpApproved {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub channel: Address,
    pub amount: i128,
    pub spent_today: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProvidersChanged {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub providers: Vec<Address>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProviderLimitChanged {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub provider: Address,
    /// 0 means the provider has no limit of its own (only the rule's daily limit).
    pub limit: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FreezeChanged {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub frozen: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CommitmentKeyChanged {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub commitment_key: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MerchantsChanged {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub merchants: Vec<Address>,
    pub max_payment: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TermsChanged {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub factory: Address,
    pub token: Address,
    pub max_refund_wait: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DailyLimitChanged {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub daily_limit: i128,
}

// ------------------------------------------------------------------ helpers

/// The rule's params, without touching their lifetime (the direct-payment path).
fn read_params(e: &Env, account: &Address, rule_id: u32) -> GuardParams {
    e.storage()
        .persistent()
        .get(&Key::Params(account.clone(), rule_id))
        .unwrap_or_else(|| panic_with_error!(e, GuardError::NotInstalled))
}

/// Renews the params when fewer than 30 days are left.
fn renew_params(e: &Env, account: &Address, rule_id: u32) {
    e.storage().persistent().extend_ttl(
        &Key::Params(account.clone(), rule_id),
        SETTINGS_TTL_THRESHOLD,
        SETTINGS_TTL_EXTEND,
    );
}

fn params(e: &Env, account: &Address, rule_id: u32) -> GuardParams {
    let p = read_params(e, account, rule_id);
    renew_params(e, account, rule_id);
    p
}

fn validate(e: &Env, p: &GuardParams) {
    if p.daily_limit <= 0
        || p.providers.len() > MAX_PROVIDERS
        || p.merchants.len() > MAX_MERCHANTS
        || p.max_payment < 0
        || p.max_payment > p.daily_limit
        || p.max_refund_wait == 0
        || p.factory == p.token
    {
        panic_with_error!(e, GuardError::InvalidParams)
    }
}

fn arg<T: TryFromVal<Env, Val>>(e: &Env, args: &Vec<Val>, i: u32) -> T {
    args.get(i)
        .and_then(|v| T::try_from_val(e, &v).ok())
        .unwrap_or_else(|| panic_with_error!(e, GuardError::NotAllowed))
}

fn today(e: &Env) -> u64 {
    e.ledger().timestamp() / DAY
}

/// Lifetime policy for an entry a check writes.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Renew {
    /// Extend to 30 days when fewer than 7 are left (channel operations).
    Yes,
    /// Never extend (direct payments: they must cost no more than a plain transfer).
    No,
}

/// Charges `amount` to today's budget and returns the new total.
fn charge(
    e: &Env,
    account: &Address,
    rule_id: u32,
    limit: i128,
    amount: i128,
    renew: Renew,
) -> i128 {
    if amount <= 0 {
        panic_with_error!(e, GuardError::InvalidAmount)
    }
    let key = Key::Spend(account.clone(), rule_id);
    let day = today(e);
    let mut s: DaySpend = e
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or(DaySpend { day, spent: 0 });
    if s.day != day {
        s = DaySpend { day, spent: 0 };
    }
    let total = s
        .spent
        .checked_add(amount)
        .unwrap_or_else(|| panic_with_error!(e, GuardError::BudgetExceeded));
    if total > limit {
        panic_with_error!(e, GuardError::BudgetExceeded)
    }
    s.spent = total;
    // Writing an existing entry keeps its TTL; only `extend_ttl` pays rent.
    e.storage().persistent().set(&key, &s);
    if renew == Renew::Yes {
        e.storage()
            .persistent()
            .extend_ttl(&key, RECORD_TTL_THRESHOLD, RECORD_TTL_EXTEND);
    }
    total
}

/// Charges `amount` to today's spend with `provider` and enforces the owner's
/// limit for it, if any. Always tracked, so a limit set later in the day counts
/// what was already sent.
fn charge_provider(
    e: &Env,
    account: &Address,
    rule_id: u32,
    provider: &Address,
    amount: i128,
) -> i128 {
    let key = Key::ProviderSpend(account.clone(), rule_id, provider.clone());
    let day = today(e);
    let mut s: DaySpend = e
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or(DaySpend { day, spent: 0 });
    if s.day != day {
        s = DaySpend { day, spent: 0 };
    }
    let total = s
        .spent
        .checked_add(amount)
        .unwrap_or_else(|| panic_with_error!(e, GuardError::ProviderBudgetExceeded));
    let limit: Option<i128> = e.storage().persistent().get(&Key::ProviderLimit(
        account.clone(),
        rule_id,
        provider.clone(),
    ));
    if limit.is_some_and(|l| total > l) {
        panic_with_error!(e, GuardError::ProviderBudgetExceeded)
    }
    s.spent = total;
    e.storage().persistent().set(&key, &s);
    e.storage()
        .persistent()
        .extend_ttl(&key, RECORD_TTL_THRESHOLD, RECORD_TTL_EXTEND);
    total
}

/// The approval left by this ledger, if any. Older ones count as absent.
fn expected(e: &Env, account: &Address) -> Option<Expected> {
    let exp: Option<Expected> = e.storage().temporary().get(&Key::Expected(account.clone()));
    exp.filter(|x| x.ledger == e.ledger().sequence())
}

fn expect(e: &Env, account: &Address, rule_id: u32, channel: &Address, amount: i128, armed: bool) {
    if expected(e, account).is_some() {
        // One channel operation at a time keeps the accounting exact.
        panic_with_error!(e, GuardError::UnexpectedTransfer)
    }
    let ledger = e.ledger().sequence();
    e.storage().temporary().set(
        &Key::Expected(account.clone()),
        &Expected {
            channel: channel.clone(),
            amount,
            armed,
            ledger,
            rule_id,
        },
    );
}

fn is_frozen(e: &Env, account: &Address, rule_id: u32) -> bool {
    e.storage()
        .persistent()
        .has(&Key::Frozen(account.clone(), rule_id))
}

fn not_frozen(e: &Env, account: &Address, rule_id: u32) {
    if is_frozen(e, account, rule_id) {
        panic_with_error!(e, GuardError::Frozen)
    }
}

/// The record of a channel that `rule_id` opened. Channels of other rules count as unknown.
fn own_channel(e: &Env, account: &Address, rule_id: u32, channel: &Address) -> ChannelInfo {
    channel_info(e, account, channel)
        .filter(|c| c.rule_id == rule_id)
        .unwrap_or_else(|| panic_with_error!(e, GuardError::UnknownChannel))
}

/// New money may go into a channel only while its provider is still approved and its voucher
/// key is still the pinned one: the owner may have changed either since the channel was opened.
fn may_take_money(e: &Env, p: &GuardParams, c: &ChannelInfo) {
    if !p.providers.contains(&c.provider) {
        panic_with_error!(e, GuardError::ProviderNotApproved)
    }
    if c.commitment_key != p.commitment_key {
        panic_with_error!(e, GuardError::CommitmentKeyNotApproved)
    }
}

/// Address the factory will deploy for `(from, salt)`.
pub fn channel_address(e: &Env, factory: &Address, from: &Address, salt: &BytesN<32>) -> Address {
    let deployment_salt: BytesN<32> = e
        .crypto()
        .sha256(&DeploymentSaltPreimage(from.clone(), salt.clone()).to_xdr(e))
        .into();
    e.deployer()
        .with_address(factory.clone(), deployment_salt)
        .deployed_address()
}

// ------------------------------------------------------------------ policy

pub fn enforce(
    e: &Env,
    context: &Context,
    authenticated_signers: &Vec<Signer>,
    context_rule: &ContextRule,
    account: &Address,
) {
    account.require_auth();
    if authenticated_signers.is_empty() {
        panic_with_error!(e, GuardError::NoSigner)
    }
    // Read without renewing: a direct payment must not pay rent (see step 6). Every other
    // admitted call renews the params below.
    let p = read_params(e, account, context_rule.id);

    let Context::Contract(ContractContext {
        contract,
        fn_name,
        args,
    }) = context
    else {
        panic_with_error!(e, GuardError::NotAllowed)
    };
    if *contract != p.token {
        renew_params(e, account, context_rule.id);
    }

    // 1. open a channel through the factory
    if *contract == p.factory && *fn_name == Symbol::new(e, "open") {
        not_frozen(e, account, context_rule.id);
        let salt: BytesN<32> = arg(e, args, 0);
        let token: Address = arg(e, args, 1);
        let from: Address = arg(e, args, 2);
        let commitment_key: BytesN<32> = arg(e, args, 3);
        let to: Address = arg(e, args, 4);
        let amount: i128 = arg(e, args, 5);
        let wait: u32 = arg(e, args, 6);
        if token != p.token || from != *account {
            panic_with_error!(e, GuardError::WrongChannelTerms)
        }
        if !p.providers.contains(&to) {
            panic_with_error!(e, GuardError::ProviderNotApproved)
        }
        if commitment_key != p.commitment_key {
            panic_with_error!(e, GuardError::CommitmentKeyNotApproved)
        }
        if wait > p.max_refund_wait {
            panic_with_error!(e, GuardError::WaitTooLong)
        }
        let channel = channel_address(e, &p.factory, account, &salt);
        if channel_info(e, account, &channel).is_some() {
            // A second `open` for the same channel can never deploy. Allowing it would let the
            // agent change which provider this channel is recorded under.
            panic_with_error!(e, GuardError::ChannelExists)
        }
        let spent = charge(
            e,
            account,
            context_rule.id,
            p.daily_limit,
            amount,
            Renew::Yes,
        );
        charge_provider(e, account, context_rule.id, &to, amount);
        let key = Key::Channel(account.clone(), channel.clone());
        let info = ChannelInfo {
            provider: to.clone(),
            commitment_key: commitment_key.clone(),
            salt: salt.clone(),
            rule_id: context_rule.id,
        };
        e.storage().persistent().set(&key, &info);
        e.storage()
            .persistent()
            .extend_ttl(&key, RECORD_TTL_THRESHOLD, RECORD_TTL_EXTEND);
        expect(e, account, context_rule.id, &channel, amount, false);
        ChannelApproved {
            smart_account: account.clone(),
            context_rule_id: context_rule.id,
            channel,
            provider: to,
            amount,
            spent_today: spent,
            salt,
            commitment_key,
            wait,
        }
        .publish(e);
        return;
    }

    // 4 and 6: a token transfer, either the deposit an approval expects or a direct payment
    // to a merchant; any other token function is refused
    if *contract == p.token {
        if *fn_name != Symbol::new(e, "transfer") {
            panic_with_error!(e, GuardError::NotAllowed)
        }
        // Checked here too: an approval written before the freeze, in this same ledger, stays unused.
        not_frozen(e, account, context_rule.id);
        let from: Address = arg(e, args, 0);
        let to: Address = arg(e, args, 1);
        let amount: i128 = arg(e, args, 2);
        if from != *account {
            panic_with_error!(e, GuardError::UnexpectedTransfer)
        }
        if let Some(exp) = expected(e, account).filter(|x| x.channel == to) {
            // 4. the deposit
            if !exp.armed || amount != exp.amount {
                panic_with_error!(e, GuardError::UnexpectedTransfer)
            }
            // Checked again here: earlier in this same ledger the owner may have removed the
            // provider or rotated the voucher key.
            let channel = own_channel(e, account, context_rule.id, &to);
            may_take_money(e, &p, &channel);
            e.storage()
                .temporary()
                .remove(&Key::Expected(account.clone()));
            return;
        }
        // 6. a direct payment. It publishes no event, writes no new entry (the day counter
        // exists since install) and extends no TTL, so the guard adds no event and no rent to
        // the transfer: x402 facilitators refuse a payment whose simulation emits any event
        // other than the token's transfer, and cap the fee they pay. The params of a
        // merchant-only agent are kept alive with `keep_alive`, or by any channel operation
        // or owner setter.
        if !p.merchants.contains(&to) {
            panic_with_error!(e, GuardError::MerchantNotApproved)
        }
        if amount <= 0 {
            panic_with_error!(e, GuardError::InvalidAmount)
        }
        if p.max_payment == 0 || amount > p.max_payment {
            panic_with_error!(e, GuardError::PaymentTooLarge)
        }
        charge(
            e,
            account,
            context_rule.id,
            p.daily_limit,
            amount,
            Renew::No,
        );
        return;
    }

    // 2, 3, 5: calls on a channel
    if *fn_name == Symbol::new(e, "__constructor") {
        let mut exp = expected(e, account)
            .unwrap_or_else(|| panic_with_error!(e, GuardError::UnexpectedTransfer));
        if exp.armed || exp.channel != *contract || exp.rule_id != context_rule.id {
            panic_with_error!(e, GuardError::UnexpectedTransfer)
        }
        exp.armed = true;
        e.storage()
            .temporary()
            .set(&Key::Expected(account.clone()), &exp);
        return;
    }

    let channel = own_channel(e, account, context_rule.id, contract);

    if *fn_name == Symbol::new(e, "top_up") {
        not_frozen(e, account, context_rule.id);
        let amount: i128 = arg(e, args, 0);
        may_take_money(e, &p, &channel);
        let spent = charge(
            e,
            account,
            context_rule.id,
            p.daily_limit,
            amount,
            Renew::Yes,
        );
        charge_provider(e, account, context_rule.id, &channel.provider, amount);
        // A channel in use stays alive: renewed with the same threshold as at `open`.
        e.storage().persistent().extend_ttl(
            &Key::Channel(account.clone(), contract.clone()),
            RECORD_TTL_THRESHOLD,
            RECORD_TTL_EXTEND,
        );
        expect(e, account, context_rule.id, contract, amount, true);
        TopUpApproved {
            smart_account: account.clone(),
            context_rule_id: context_rule.id,
            channel: contract.clone(),
            amount,
            spent_today: spent,
        }
        .publish(e);
        return;
    }

    // Money can only come back: allowed even while frozen, after the provider was removed or
    // after the voucher key was rotated.
    if *fn_name == Symbol::new(e, "close_start") || *fn_name == Symbol::new(e, "refund") {
        return;
    }

    panic_with_error!(e, GuardError::NotAllowed)
}

pub fn install(e: &Env, p: &GuardParams, context_rule: &ContextRule, account: &Address) {
    account.require_auth();
    validate(e, p);
    let key = Key::Params(account.clone(), context_rule.id);
    if e.storage().persistent().has(&key) {
        panic_with_error!(e, GuardError::AlreadyInstalled)
    }
    e.storage().persistent().set(&key, p);
    e.storage()
        .persistent()
        .extend_ttl(&key, SETTINGS_TTL_THRESHOLD, SETTINGS_TTL_EXTEND);
    // The day counter is created here, so that a direct payment never creates an entry. A
    // reinstall keeps the counter it finds: removing and adding the policy does not reset it.
    let spend = Key::Spend(account.clone(), context_rule.id);
    if !e.storage().persistent().has(&spend) {
        let day = today(e);
        e.storage()
            .persistent()
            .set(&spend, &DaySpend { day, spent: 0 });
        e.storage()
            .persistent()
            .extend_ttl(&spend, RECORD_TTL_THRESHOLD, RECORD_TTL_EXTEND);
    }
    GuardInstalled {
        smart_account: account.clone(),
        context_rule_id: context_rule.id,
        params: p.clone(),
    }
    .publish(e);
}

/// Called by the smart account when the policy leaves a rule (`remove_policy` or
/// `remove_context_rule`). Deletes the rule's params and nothing else: today's spend, the
/// freeze, provider limits and spend, and the channel records stay. So removing the policy and
/// adding it again cannot reset today's budget or lift a freeze; to change the factory, the
/// token or the refund wait, use [`set_terms`] instead.
///
/// Never call `remove_policy` on the agent's rule: until the policy is added again, the rule
/// has a signer and no policy, so the agent key can do anything the account can. To retire an
/// agent, remove its whole rule with `remove_context_rule`.
pub fn uninstall(e: &Env, context_rule: &ContextRule, account: &Address) {
    account.require_auth();
    let key = Key::Params(account.clone(), context_rule.id);
    if !e.storage().persistent().has(&key) {
        panic_with_error!(e, GuardError::NotInstalled)
    }
    e.storage().persistent().remove(&key);
    GuardUninstalled {
        smart_account: account.clone(),
        context_rule_id: context_rule.id,
    }
    .publish(e);
}

/// Owner only: the emergency stop. While frozen, no money goes into channels;
/// closing channels and taking money back still work. The provider list, the
/// limits and today's spend are untouched, so unfreezing restores them as they were.
pub fn set_frozen(e: &Env, frozen: bool, rule_id: u32, account: &Address) {
    account.require_auth();
    params(e, account, rule_id); // installed?
    let key = Key::Frozen(account.clone(), rule_id);
    if frozen {
        e.storage().persistent().set(&key, &true);
        e.storage()
            .persistent()
            .extend_ttl(&key, SETTINGS_TTL_THRESHOLD, SETTINGS_TTL_EXTEND);
    } else {
        e.storage().persistent().remove(&key);
    }
    FreezeChanged {
        smart_account: account.clone(),
        context_rule_id: rule_id,
        frozen,
    }
    .publish(e);
}

pub fn frozen(e: &Env, rule_id: u32, account: &Address) -> bool {
    is_frozen(e, account, rule_id)
}

/// Read-only. Refuses with `UnexpectedTransfer` while an approval written in this ledger for
/// `account` is still waiting for its deposit.
///
/// Pepe's account calls it at the end of `__check_auth` whenever the agent's rule signed, so an
/// approval must be used inside the signed tree that wrote it: a tree that hides an `open` or a
/// `top_up` under another call is refused whole, and nothing it approved is left behind. A
/// wallet that does not call it keeps the weaker guarantee that an approval dies with its ledger.
pub fn assert_settled(e: &Env, account: &Address) {
    if expected(e, account).is_some() {
        panic_with_error!(e, GuardError::UnexpectedTransfer)
    }
}

/// Anyone, no authorization: renew the rule's params and freeze flag to 90 days and its day
/// counter to 30 days. The caller pays the rent. Direct payments never renew anything, so an
/// agent that only pays merchants needs the owner or a keeper to call this now and then;
/// otherwise its entries are archived, and the next transaction that touches them pays the
/// restore fee, which can exceed an x402 facilitator's fee cap.
pub fn keep_alive(e: &Env, account: &Address, rule_id: u32) {
    let params = Key::Params(account.clone(), rule_id);
    if !e.storage().persistent().has(&params) {
        panic_with_error!(e, GuardError::NotInstalled)
    }
    let p = e.storage().persistent();
    p.extend_ttl(&params, SETTINGS_TTL_EXTEND, SETTINGS_TTL_EXTEND);
    let frozen = Key::Frozen(account.clone(), rule_id);
    if p.has(&frozen) {
        p.extend_ttl(&frozen, SETTINGS_TTL_EXTEND, SETTINGS_TTL_EXTEND);
    }
    let spend = Key::Spend(account.clone(), rule_id);
    if p.has(&spend) {
        p.extend_ttl(&spend, RECORD_TTL_EXTEND, RECORD_TTL_EXTEND);
    }
}

/// Owner only: change the channel factory, the token and the longest refund wait the agent may
/// accept, keeping everything else (providers, limits, today's spend, the freeze). Limits are
/// in the token's base units, so review them when the token changes. Channels opened before
/// keep working with the factory and token they were opened with: they can still be closed
/// and refunded, but `top_up` of a channel in the old token fails, because its deposit is no
/// longer a transfer of the configured token.
pub fn set_terms(
    e: &Env,
    factory: &Address,
    token: &Address,
    max_refund_wait: u32,
    rule_id: u32,
    account: &Address,
) {
    account.require_auth();
    let mut p = params(e, account, rule_id);
    p.factory = factory.clone();
    p.token = token.clone();
    p.max_refund_wait = max_refund_wait;
    validate(e, &p);
    e.storage()
        .persistent()
        .set(&Key::Params(account.clone(), rule_id), &p);
    TermsChanged {
        smart_account: account.clone(),
        context_rule_id: rule_id,
        factory: factory.clone(),
        token: token.clone(),
        max_refund_wait,
    }
    .publish(e);
}

/// Owner only: replace the pinned voucher key (for example after rotating it).
/// Channels opened for the old key can still be closed and refunded, but they take no new
/// money: `top_up` and its deposit are refused with `CommitmentKeyNotApproved`.
pub fn set_commitment_key(e: &Env, commitment_key: &BytesN<32>, rule_id: u32, account: &Address) {
    account.require_auth();
    let mut p = params(e, account, rule_id);
    p.commitment_key = commitment_key.clone();
    e.storage()
        .persistent()
        .set(&Key::Params(account.clone(), rule_id), &p);
    CommitmentKeyChanged {
        smart_account: account.clone(),
        context_rule_id: rule_id,
        commitment_key: commitment_key.clone(),
    }
    .publish(e);
}

pub fn set_providers(e: &Env, providers: &Vec<Address>, rule_id: u32, account: &Address) {
    account.require_auth();
    let mut p = params(e, account, rule_id);
    p.providers = providers.clone();
    validate(e, &p);
    e.storage()
        .persistent()
        .set(&Key::Params(account.clone(), rule_id), &p);
    ProvidersChanged {
        smart_account: account.clone(),
        context_rule_id: rule_id,
        providers: providers.clone(),
    }
    .publish(e);
}

/// Owner only: replace the merchants the agent may pay directly, and the largest single
/// payment (0 turns direct payments off).
pub fn set_merchants(
    e: &Env,
    merchants: &Vec<Address>,
    max_payment: i128,
    rule_id: u32,
    account: &Address,
) {
    account.require_auth();
    let mut p = params(e, account, rule_id);
    p.merchants = merchants.clone();
    p.max_payment = max_payment;
    validate(e, &p);
    e.storage()
        .persistent()
        .set(&Key::Params(account.clone(), rule_id), &p);
    MerchantsChanged {
        smart_account: account.clone(),
        context_rule_id: rule_id,
        merchants: merchants.clone(),
        max_payment,
    }
    .publish(e);
}

pub fn set_daily_limit(e: &Env, daily_limit: i128, rule_id: u32, account: &Address) {
    account.require_auth();
    let mut p = params(e, account, rule_id);
    p.daily_limit = daily_limit;
    validate(e, &p);
    e.storage()
        .persistent()
        .set(&Key::Params(account.clone(), rule_id), &p);
    DailyLimitChanged {
        smart_account: account.clone(),
        context_rule_id: rule_id,
        daily_limit,
    }
    .publish(e);
}

/// Owner only: a daily cap for one provider, inside the rule's daily limit.
/// `limit` 0 removes the cap.
pub fn set_provider_limit(
    e: &Env,
    provider: &Address,
    limit: i128,
    rule_id: u32,
    account: &Address,
) {
    account.require_auth();
    params(e, account, rule_id); // installed?
    if limit < 0 {
        panic_with_error!(e, GuardError::InvalidParams)
    }
    let key = Key::ProviderLimit(account.clone(), rule_id, provider.clone());
    if limit == 0 {
        e.storage().persistent().remove(&key);
    } else {
        e.storage().persistent().set(&key, &limit);
        e.storage()
            .persistent()
            .extend_ttl(&key, SETTINGS_TTL_THRESHOLD, SETTINGS_TTL_EXTEND);
    }
    ProviderLimitChanged {
        smart_account: account.clone(),
        context_rule_id: rule_id,
        provider: provider.clone(),
        limit,
    }
    .publish(e);
}

pub fn provider_limit(
    e: &Env,
    rule_id: u32,
    account: &Address,
    provider: &Address,
) -> Option<i128> {
    e.storage().persistent().get(&Key::ProviderLimit(
        account.clone(),
        rule_id,
        provider.clone(),
    ))
}

pub fn provider_spent_today(e: &Env, rule_id: u32, account: &Address, provider: &Address) -> i128 {
    let s: Option<DaySpend> = e.storage().persistent().get(&Key::ProviderSpend(
        account.clone(),
        rule_id,
        provider.clone(),
    ));
    match s {
        Some(s) if s.day == today(e) => s.spent,
        _ => 0,
    }
}

pub fn get_params(e: &Env, rule_id: u32, account: &Address) -> GuardParams {
    params(e, account, rule_id)
}

pub fn spent_today(e: &Env, rule_id: u32, account: &Address) -> i128 {
    let s: Option<DaySpend> = e
        .storage()
        .persistent()
        .get(&Key::Spend(account.clone(), rule_id));
    match s {
        Some(s) if s.day == today(e) => s.spent,
        _ => 0,
    }
}

pub fn channel_info(e: &Env, account: &Address, channel: &Address) -> Option<ChannelInfo> {
    e.storage()
        .persistent()
        .get(&Key::Channel(account.clone(), channel.clone()))
}

pub fn channel_provider(e: &Env, account: &Address, channel: &Address) -> Option<Address> {
    channel_info(e, account, channel).map(|c| c.provider)
}
