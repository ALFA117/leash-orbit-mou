//! # Smart Account Example - Multisig
//!
//! A core smart account contract implementation that demonstrates the use of
//! context rules, signers, and policies. This contract can be configured as
//! a multisig by using the simple threshold policy, or customized with other
//! policies for different authorization patterns. This contract is upgradeable.
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractimpl, contracttype, IntoVal,
    crypto::Hash,
    Address, BytesN, Env, Map, String, Symbol, Val, Vec,
};
use stellar_accounts::smart_account::{
    self, AuthDigestPreimage, AuthPayload, ContextRule, ContextRuleType, ExecutionEntryPoint,
    Signer, SmartAccount, SmartAccountError,
};
use stellar_contract_utils::upgradeable::{self as upgradeable, Upgradeable};

/// Mirror of `channel_guard::GuardParams` (same field names and types, so the
/// same XDR). Declared here so this contract does not link the policy's code.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuardParams {
    pub factory: Address,
    pub token: Address,
    pub providers: Vec<Address>,
    pub commitment_key: BytesN<32>,
    pub daily_limit: i128,
    pub max_refund_wait: u32,
}

#[contract]
pub struct MultisigContract;

#[contractimpl]
impl MultisigContract {
    /// Creates Pepe's two rules in one step:
    ///
    /// * rule 0, `owner`: `Default` context, the human's signers, no policy.
    /// * rule 1, `agent`: `Default` context, the agent's signer, and the
    ///   channel-guard policy as its only policy, so the agent can only fund
    ///   payment channels to approved providers within a daily budget.
    ///
    /// Leash Orbit Mou change: the upstream example takes one rule
    /// (`name, signers, policies`); this constructor installs both so the
    /// account is born already on a leash.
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

    pub fn batch_add_signer(e: &Env, context_rule_id: u32, signers: Vec<Signer>) {
        e.current_contract_address().require_auth();

        smart_account::batch_add_signer(e, context_rule_id, &signers);
    }
}

#[contractimpl]
impl CustomAccountInterface for MultisigContract {
    type Error = SmartAccountError;
    type Signature = AuthPayload;

    /// Verify authorization for the smart account.
    ///
    /// This function is called by the Soroban host when authorization is
    /// required. It validates signatures against the configured context
    /// rules and policies.
    ///
    /// # Arguments
    ///
    /// * `signature_payload` - Hash of the data that was signed
    /// * `signatures` - Map of signers to their signature data
    /// * `auth_contexts` - Contexts being authorized (contract calls,
    ///   deployments, etc.)
    ///
    /// # Returns
    ///
    /// * `Ok(())` if authorization succeeds
    /// * `Err(SmartAccountError)` if authorization fails
    fn __check_auth(
        e: Env,
        signature_payload: Hash<32>,
        signatures: AuthPayload,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Self::Error> {
        smart_account::do_check_auth(&e, &signature_payload, &signatures, &auth_contexts)
    }
}

#[contractimpl(contracttrait)]
impl SmartAccount for MultisigContract {}

#[contractimpl(contracttrait)]
impl ExecutionEntryPoint for MultisigContract {}

#[contractimpl]
impl Upgradeable for MultisigContract {
    fn upgrade(e: &Env, new_wasm_hash: BytesN<32>, _operator: Address) {
        e.current_contract_address().require_auth();
        upgradeable::upgrade(e, &new_wasm_hash);
    }
}
