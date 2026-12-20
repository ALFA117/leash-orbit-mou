//! # Smart Account Example - Multisig
//!
//! A core smart account contract implementation that demonstrates the use of
//! context rules, signers, and policies. This contract can be configured as
//! a multisig by using the simple threshold policy, or customized with other
//! policies for different authorization patterns. This contract is upgradeable.
//!
//! Leash Orbit Mou changes (v6), on top of the upstream example:
//!
//! * The constructor creates the owner rule and the agent rule (with
//!   channel-guard as its only policy), and refuses an agent signer that is
//!   also an owner (`AgentIsOwner`, 4200).
//! * `__check_auth` asks channel-guard to confirm that nothing a guarded rule
//!   approved is left pending (`assert_settled`), so every channel approval is
//!   used inside the signed tree that wrote it. A guarded rule is the agent
//!   rule or any other rule whose policies include the same channel-guard.
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractclient, contracterror, contractimpl, contracttype,
    crypto::Hash,
    panic_with_error, Address, BytesN, Env, IntoVal, Map, String, Symbol, Val, Vec,
};
use stellar_accounts::{
    smart_account::{
        self, AuthDigestPreimage, AuthPayload, ContextRule, ContextRuleType, ExecutionEntryPoint,
        Signer, SmartAccount, SmartAccountError,
    },
    verifiers::VerifierClient,
};
use stellar_contract_utils::upgradeable::{self as upgradeable, Upgradeable};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PepeAccountError {
    /// The agent's signer is also one of the owners: its signature alone would
    /// satisfy the owner rule, which has no policy, and the leash would mean nothing.
    AgentIsOwner = 4200,
}

/// The agent rule this account created in its constructor, and its policy.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Leash {
    pub guard: Address,
    pub agent_rule_id: u32,
}

#[contracttype]
enum PepeKey {
    Leash,
}

/// The one channel-guard function this account calls.
#[contractclient(name = "GuardClient")]
pub trait GuardInterface {
    fn assert_settled(e: Env, smart_account: Address);
}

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
    pub merchants: Vec<Address>,
    pub max_payment: i128,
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
    ///
    /// Panics with `AgentIsOwner` if the agent's signer is also an owner.
    pub fn __constructor(
        e: &Env,
        owners: Vec<Signer>,
        agent: Signer,
        guard: Address,
        guard_params: GuardParams,
    ) {
        if is_one_of(e, &agent, &owners) {
            panic_with_error!(e, PepeAccountError::AgentIsOwner)
        }
        smart_account::add_context_rule(
            e,
            &ContextRuleType::Default,
            &String::from_str(e, "owner"),
            None,
            &owners,
            &Map::new(e),
        );
        let mut policies = Map::new(e);
        policies.set(guard.clone(), guard_params.into_val(e));
        let agent_rule = smart_account::add_context_rule(
            e,
            &ContextRuleType::Default,
            &String::from_str(e, "agent"),
            None,
            &Vec::from_array(e, [agent]),
            &policies,
        );
        e.storage().instance().set(
            &PepeKey::Leash,
            &Leash {
                guard,
                agent_rule_id: agent_rule.id,
            },
        );
    }

    /// The agent rule created by the constructor and its channel-guard.
    pub fn leash(e: &Env) -> Option<Leash> {
        e.storage().instance().get(&PepeKey::Leash)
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
    ///
    /// Leash Orbit Mou change: when a guarded rule (the agent rule, or any other
    /// rule whose policies include the same channel-guard, for example a second
    /// agent the owner added with `add_context_rule`) signed any of the
    /// contexts, channel-guard must also confirm that every approval it wrote
    /// while checking them was used by them (`assert_settled`). The agent could
    /// otherwise sign an `open` or a `top_up` that the transaction never makes,
    /// hidden under another call, and use the approval later in the ledger
    /// with a bare token transfer. Not called when only unguarded rules signed
    /// (the owner's): the owner's calls to channel-guard's setters run with the
    /// guard on the stack, and calling it again would be refused as re-entry.
    fn __check_auth(
        e: Env,
        signature_payload: Hash<32>,
        signatures: AuthPayload,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Self::Error> {
        smart_account::do_check_auth(&e, &signature_payload, &signatures, &auth_contexts)?;
        // `None` only for an account upgraded from a version without a leash record.
        let leash: Option<Leash> = e.storage().instance().get(&PepeKey::Leash);
        if let Some(leash) = leash {
            if a_guarded_rule_signed(&e, &leash, &signatures.context_rule_ids) {
                GuardClient::new(&e, &leash.guard).assert_settled(&e.current_contract_address());
            }
        }
        Ok(())
    }
}

/// Whether any of `rule_ids` is the agent rule or another rule with the leash's
/// channel-guard among its policies. `do_check_auth` has already loaded every one
/// of these rules, so they exist.
fn a_guarded_rule_signed(e: &Env, leash: &Leash, rule_ids: &Vec<u32>) -> bool {
    let mut seen: Vec<u32> = Vec::new(e);
    for id in rule_ids.iter() {
        if id == leash.agent_rule_id {
            return true;
        }
        if seen.contains(id) {
            continue;
        }
        seen.push_back(id);
        if smart_account::get_context_rule(e, id)
            .policies
            .contains(&leash.guard)
        {
            return true;
        }
    }
    false
}

/// Whether `signer` is one of `signers`. External signers of the same verifier
/// are compared by canonical key, as the smart account compares them, so two
/// encodings of one key count as the same signer.
fn is_one_of(e: &Env, signer: &Signer, signers: &Vec<Signer>) -> bool {
    if signers.contains(signer) {
        return true;
    }
    let Signer::External(verifier, key) = signer else {
        return false;
    };
    let mut same_verifier: Vec<Val> = Vec::new(e);
    for s in signers.iter() {
        if let Signer::External(v, k) = s {
            if v == *verifier {
                same_verifier.push_back(k.into_val(e));
            }
        }
    }
    if same_verifier.is_empty() {
        return false;
    }
    let client = VerifierClient::new(e, verifier);
    let canonical = client.canonicalize_key(&key.into_val(e));
    client
        .batch_canonicalize_key(&same_verifier)
        .contains(canonical)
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
