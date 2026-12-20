#![no_std]
//! channel-guard policy contract (v6). See [`guard`] for the operations it admits, the
//! budgets, the approvals and the error table (4100 to 4117), and
//! `docs/USE-CHANNEL-GUARD.md` for how to attach it to a smart account.
pub mod guard;

use soroban_sdk::{auth::Context, contract, contractimpl, Address, BytesN, Env, Vec};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, Signer},
};

pub use guard::{ChannelInfo, GuardError, GuardParams};

#[contract]
pub struct ChannelGuard;

#[contractimpl]
impl Policy for ChannelGuard {
    type AccountParams = GuardParams;

    fn enforce(
        e: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        guard::enforce(
            e,
            &context,
            &authenticated_signers,
            &context_rule,
            &smart_account,
        )
    }

    fn install(
        e: &Env,
        install_params: GuardParams,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        guard::install(e, &install_params, &context_rule, &smart_account)
    }

    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        guard::uninstall(e, &context_rule, &smart_account)
    }
}

#[contractimpl]
impl ChannelGuard {
    /// Owner only (through the smart account): replace the approved providers.
    pub fn set_providers(
        e: &Env,
        providers: Vec<Address>,
        context_rule_id: u32,
        smart_account: Address,
    ) {
        guard::set_providers(e, &providers, context_rule_id, &smart_account)
    }

    /// Owner only (through the smart account): replace the merchants the agent may pay
    /// directly with `token.transfer`, and the largest single payment (0 turns them off).
    pub fn set_merchants(
        e: &Env,
        merchants: Vec<Address>,
        max_payment: i128,
        context_rule_id: u32,
        smart_account: Address,
    ) {
        guard::set_merchants(e, &merchants, max_payment, context_rule_id, &smart_account)
    }

    /// Owner only (through the smart account): the emergency stop. `true` freezes
    /// the agent (no money into channels), `false` unfreezes it.
    pub fn set_frozen(e: &Env, frozen: bool, context_rule_id: u32, smart_account: Address) {
        guard::set_frozen(e, frozen, context_rule_id, &smart_account)
    }

    pub fn frozen(e: &Env, context_rule_id: u32, smart_account: Address) -> bool {
        guard::frozen(e, context_rule_id, &smart_account)
    }

    /// Read-only: panics with `UnexpectedTransfer` (#4110) while an approval written in this
    /// ledger for `smart_account` waits for its deposit. Smart accounts call it at the end of
    /// `__check_auth` so that every approval is used in the signed tree that wrote it.
    pub fn assert_settled(e: &Env, smart_account: Address) {
        guard::assert_settled(e, &smart_account)
    }

    /// Anyone, no authorization (the caller pays the rent): renew the rule's params and freeze
    /// flag to 90 days and its day counter to 30 days. Direct payments renew nothing, so an
    /// agent that only pays merchants is kept alive by the owner or a keeper calling this.
    pub fn keep_alive(e: &Env, smart_account: Address, context_rule_id: u32) {
        guard::keep_alive(e, &smart_account, context_rule_id)
    }

    /// Owner only (through the smart account): change the channel factory, the token and the
    /// longest refund wait the agent may accept. Providers, limits, today's spend and the
    /// freeze stay as they are.
    pub fn set_terms(
        e: &Env,
        factory: Address,
        token: Address,
        max_refund_wait: u32,
        context_rule_id: u32,
        smart_account: Address,
    ) {
        guard::set_terms(
            e,
            &factory,
            &token,
            max_refund_wait,
            context_rule_id,
            &smart_account,
        )
    }

    /// Owner only (through the smart account): pin a new voucher key. Channels opened for the
    /// old key can still be closed and refunded, but take no new money.
    pub fn set_commitment_key(
        e: &Env,
        commitment_key: BytesN<32>,
        context_rule_id: u32,
        smart_account: Address,
    ) {
        guard::set_commitment_key(e, &commitment_key, context_rule_id, &smart_account)
    }

    /// Owner only (through the smart account): change the daily budget.
    pub fn set_daily_limit(
        e: &Env,
        daily_limit: i128,
        context_rule_id: u32,
        smart_account: Address,
    ) {
        guard::set_daily_limit(e, daily_limit, context_rule_id, &smart_account)
    }

    /// Owner only (through the smart account): a daily cap for one provider,
    /// inside the daily budget. 0 removes it.
    pub fn set_provider_limit(
        e: &Env,
        provider: Address,
        limit: i128,
        context_rule_id: u32,
        smart_account: Address,
    ) {
        guard::set_provider_limit(e, &provider, limit, context_rule_id, &smart_account)
    }

    pub fn provider_limit(
        e: &Env,
        context_rule_id: u32,
        smart_account: Address,
        provider: Address,
    ) -> Option<i128> {
        guard::provider_limit(e, context_rule_id, &smart_account, &provider)
    }

    pub fn provider_spent_today(
        e: &Env,
        context_rule_id: u32,
        smart_account: Address,
        provider: Address,
    ) -> i128 {
        guard::provider_spent_today(e, context_rule_id, &smart_account, &provider)
    }

    pub fn params(e: &Env, context_rule_id: u32, smart_account: Address) -> GuardParams {
        guard::get_params(e, context_rule_id, &smart_account)
    }

    pub fn spent_today(e: &Env, context_rule_id: u32, smart_account: Address) -> i128 {
        guard::spent_today(e, context_rule_id, &smart_account)
    }

    /// The provider of a channel this policy approved, if any.
    pub fn channel_provider(e: &Env, smart_account: Address, channel: Address) -> Option<Address> {
        guard::channel_provider(e, &smart_account, &channel)
    }

    /// What the policy recorded about a channel it approved: provider, voucher key, salt and
    /// the rule that opened it.
    pub fn channel_info(e: &Env, smart_account: Address, channel: Address) -> Option<ChannelInfo> {
        guard::channel_info(e, &smart_account, &channel)
    }

    /// The channel address the factory will deploy for this account and salt.
    pub fn channel_address(
        e: &Env,
        factory: Address,
        smart_account: Address,
        salt: BytesN<32>,
    ) -> Address {
        guard::channel_address(e, &factory, &smart_account, &salt)
    }
}

#[cfg(test)]
mod test;
