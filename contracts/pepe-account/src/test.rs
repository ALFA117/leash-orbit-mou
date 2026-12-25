//! Unit tests of the Leash Orbit Mou changes, with a mock verifier and a mock
//! policy. The end-to-end tests with the real channel-guard, factory and
//! channels live in `contracts/channel-guard/src/test.rs`.
extern crate std;

use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contractimpl, map, symbol_short,
    testutils::Address as _,
    vec,
    xdr::{
        InvokeContractArgs, ScVal, SorobanAddressCredentials, SorobanAuthorizationEntry,
        SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials, VecM,
    },
    Address, Bytes, BytesN, Env, IntoVal, Map, String, TryFromVal, Val, Vec,
};
use stellar_accounts::smart_account::{AuthPayload, ContextRule, ContextRuleType, Signer};

use crate::{GuardParams, Leash, MultisigContract, MultisigContractClient};

/// Accepts any signature. Keys are canonicalized to their first 32 bytes, so a
/// key with extra trailing bytes is another encoding of the same key.
#[contract]
struct MockVerifier;

#[contractimpl]
impl MockVerifier {
    pub fn verify(_e: &Env, _hash: Bytes, _key_data: Val, _sig_data: Val) -> bool {
        true
    }
    pub fn canonicalize_key(e: &Env, key_data: Val) -> Bytes {
        Bytes::try_from_val(e, &key_data).unwrap().slice(0..32)
    }
    pub fn batch_canonicalize_key(e: &Env, key_data: Vec<Val>) -> Vec<Bytes> {
        Vec::from_iter(
            e,
            key_data
                .iter()
                .map(|k| Bytes::try_from_val(e, &k).unwrap().slice(0..32)),
        )
    }
}

/// A policy that allows everything and counts `assert_settled` calls.
#[contract]
struct MockGuard;

#[contractimpl]
impl MockGuard {
    pub fn install(_e: &Env, _param: Val, _rule: ContextRule, _account: Address) {}
    pub fn uninstall(_e: &Env, _rule: ContextRule, _account: Address) {}
    pub fn enforce(
        _e: &Env,
        _context: Context,
        _signers: Vec<Signer>,
        _rule: ContextRule,
        _account: Address,
    ) {
    }
    pub fn assert_settled(e: &Env, _account: Address) {
        let n: u32 = e.storage().instance().get(&symbol_short!("n")).unwrap_or(0);
        e.storage().instance().set(&symbol_short!("n"), &(n + 1));
    }
    pub fn settled_calls(e: &Env) -> u32 {
        e.storage().instance().get(&symbol_short!("n")).unwrap_or(0)
    }
}

/// Something the account authorizes.
#[contract]
struct Target;

#[contractimpl]
impl Target {
    pub fn ping(_e: &Env, who: Address) {
        who.require_auth();
    }
}

fn sv<T: IntoVal<Env, Val>>(e: &Env, v: T) -> ScVal {
    ScVal::try_from_val(e, &v.into_val(e)).unwrap()
}

struct S {
    e: Env,
    verifier: Address,
    guard: Address,
    params: GuardParams,
}

fn setup() -> S {
    let e = Env::default();
    let verifier = e.register(MockVerifier, ());
    let guard = e.register(MockGuard, ());
    let params = GuardParams {
        factory: Address::generate(&e),
        token: Address::generate(&e),
        providers: vec![&e, Address::generate(&e)],
        commitment_key: BytesN::from_array(&e, &[5; 32]),
        daily_limit: 1,
        max_refund_wait: 1,
        merchants: vec![&e],
        max_payment: 0,
    };
    S {
        e,
        verifier,
        guard,
        params,
    }
}

impl S {
    fn key(&self, bytes: &[u8]) -> Signer {
        Signer::External(self.verifier.clone(), Bytes::from_slice(&self.e, bytes))
    }

    fn account(&self, owners: Vec<Signer>, agent: Signer) -> Address {
        self.e.register(
            MultisigContract,
            (owners, agent, self.guard.clone(), self.params.clone()),
        )
    }

    /// `signer` authorizes `account` to call `Target.ping(account)` under `rule`.
    fn ping_as(&self, account: &Address, signer: &Signer, rule: u32) {
        let e = &self.e;
        let target = e.register(Target, ());
        let payload = AuthPayload {
            signers: map![e, (signer.clone(), Bytes::from_array(e, &[9; 64]))],
            context_rule_ids: vec![e, rule],
        };
        let arg = sv(e, account.clone());
        e.set_auths(&[SorobanAuthorizationEntry {
            credentials: SorobanCredentials::Address(SorobanAddressCredentials {
                address: account.into(),
                nonce: rule as i64,
                signature_expiration_ledger: e.ledger().sequence() + 100,
                signature: sv(e, payload),
            }),
            root_invocation: SorobanAuthorizedInvocation {
                function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
                    contract_address: (&target).into(),
                    function_name: "ping".try_into().unwrap(),
                    args: std::vec![arg].try_into().unwrap(),
                }),
                sub_invocations: VecM::default(),
            },
        }]);
        TargetClient::new(e, &target).ping(account);
    }

    fn settled_calls(&self) -> u32 {
        MockGuardClient::new(&self.e, &self.guard).settled_calls()
    }
}

#[test]
fn the_constructor_records_the_agent_rule_and_its_guard() {
    let s = setup();
    let account = s.account(vec![&s.e, s.key(&[1; 32])], s.key(&[2; 32]));
    assert_eq!(
        MultisigContractClient::new(&s.e, &account).leash(),
        Some(Leash {
            guard: s.guard.clone(),
            agent_rule_id: 1,
        })
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #4200)")] // AgentIsOwner
fn an_agent_that_is_also_an_owner_is_refused() {
    let s = setup();
    s.account(
        vec![&s.e, s.key(&[1; 32]), s.key(&[2; 32])],
        s.key(&[2; 32]),
    );
}

/// The same key in another encoding: the verifier says it is the same key.
#[test]
#[should_panic(expected = "Error(Contract, #4200)")] // AgentIsOwner
fn an_agent_key_that_canonicalizes_to_an_owner_key_is_refused() {
    let s = setup();
    let mut longer = [2u8; 33];
    longer[32] = 0;
    s.account(vec![&s.e, s.key(&[2; 32])], s.key(&longer));
}

#[test]
#[should_panic(expected = "Error(Contract, #4200)")] // AgentIsOwner
fn a_delegated_agent_that_is_also_an_owner_is_refused() {
    let s = setup();
    let who = Signer::Delegated(Address::generate(&s.e));
    s.account(vec![&s.e, who.clone()], who);
}

/// `assert_settled` runs when the agent's rule signs, never for the owner's rule.
#[test]
fn only_the_agent_rule_asks_the_guard_to_confirm_settlement() {
    let s = setup();
    let (owner, agent) = (s.key(&[1; 32]), s.key(&[2; 32]));
    let account = s.account(vec![&s.e, owner.clone()], agent.clone());
    s.ping_as(&account, &owner, 0);
    assert_eq!(s.settled_calls(), 0);
    s.ping_as(&account, &agent, 1);
    assert_eq!(s.settled_calls(), 1);
}

impl S {
    /// The owner adds a rule with `key` as signer and `policy` as its only policy (set-up only,
    /// with mocked auth).
    fn add_rule(&self, account: &Address, key: &Signer, policy: &Address) -> u32 {
        let e = &self.e;
        e.mock_all_auths();
        let mut policies: Map<Address, Val> = Map::new(e);
        policies.set(policy.clone(), self.params.clone().into_val(e));
        MultisigContractClient::new(e, account)
            .add_context_rule(
                &ContextRuleType::Default,
                &String::from_str(e, "agent2"),
                &None,
                &vec![e, key.clone()],
                &policies,
            )
            .id
    }
}

/// A second rule that carries the same channel-guard is leashed the same way: the account asks
/// the guard to confirm settlement when that rule signs. A rule with another policy is not.
#[test]
fn every_rule_with_the_guard_asks_it_to_confirm_settlement() {
    let s = setup();
    let (owner, agent) = (s.key(&[1; 32]), s.key(&[2; 32]));
    let account = s.account(vec![&s.e, owner.clone()], agent);
    let (agent2, agent3) = (s.key(&[3; 32]), s.key(&[4; 32]));
    let rule2 = s.add_rule(&account, &agent2, &s.guard);
    let other_policy = s.e.register(MockGuard, ());
    let rule3 = s.add_rule(&account, &agent3, &other_policy);

    s.ping_as(&account, &agent3, rule3);
    assert_eq!(s.settled_calls(), 0);
    s.ping_as(&account, &agent2, rule2);
    assert_eq!(s.settled_calls(), 1);
    s.ping_as(&account, &owner, 0);
    assert_eq!(s.settled_calls(), 1);
}

/// The owner and a second guarded agent sign one tree together, each under its own rule. The
/// settlement check does not depend on which rule comes first or how often one repeats.
#[test]
fn a_guarded_rule_is_found_anywhere_in_a_mixed_tree() {
    let s = setup();
    let e = &s.e;
    let owner = s.key(&[1; 32]);
    let account = s.account(vec![e, owner.clone()], s.key(&[2; 32]));
    let agent2 = s.key(&[3; 32]);
    let rule2 = s.add_rule(&account, &agent2, &s.guard);
    let sig = Bytes::from_array(e, &[9; 64]);
    for (n, ids) in [
        vec![e, 0, rule2],
        vec![e, 0, 0, rule2],
        vec![e, rule2, 0, 0],
        vec![e, 0, rule2, 0, rule2],
    ]
    .into_iter()
    .enumerate()
    {
        let ping = Context::Contract(ContractContext {
            contract: Address::generate(e),
            fn_name: symbol_short!("ping"),
            args: vec![e],
        });
        let payload = AuthPayload {
            signers: map![
                e,
                (owner.clone(), sig.clone()),
                (agent2.clone(), sig.clone())
            ],
            context_rule_ids: ids.clone(),
        };
        let contexts = Vec::from_iter(e, ids.iter().map(|_| ping.clone()));
        let r = e.try_invoke_contract_check_auth::<soroban_sdk::Error>(
            &account,
            &BytesN::from_array(e, &[0; 32]),
            payload.into_val(e),
            &contexts,
        );
        assert_eq!(r, Ok(()));
        assert_eq!(s.settled_calls(), n as u32 + 1, "{ids:?}");
    }
}

/// PINNED LIMIT (v6, deployed): `AgentIsOwner` compares keys of the same verifier only. One key
/// given to the owner under one verifier contract and to the agent under another is accepted,
/// although whoever holds it can sign as the owner. Use different keys for the owner and Pepe.
#[test]
fn one_key_under_two_verifiers_is_not_recognised_as_the_same_signer() {
    let s = setup();
    let other_verifier = s.e.register(MockVerifier, ());
    let agent = Signer::External(other_verifier, Bytes::from_slice(&s.e, &[1; 32]));
    let account = s.account(vec![&s.e, s.key(&[1; 32])], agent);
    let client = MultisigContractClient::new(&s.e, &account);
    assert_eq!(client.leash().unwrap().agent_rule_id, 1);
}

/// The agent's own rule is asked for settlement even after the owner took the guard off it (a
/// mistake the docs warn about): the account goes by the rule's id, not by its policies.
#[test]
fn the_agent_rule_asks_for_settlement_even_without_its_guard() {
    let s = setup();
    let agent = s.key(&[2; 32]);
    let account = s.account(vec![&s.e, s.key(&[1; 32])], agent.clone());
    let client = MultisigContractClient::new(&s.e, &account);
    s.e.mock_all_auths();
    client.remove_policy(&1, &client.get_policy_id(&s.guard));
    assert!(client.get_context_rule(&1).policies.is_empty());
    s.ping_as(&account, &agent, 1);
    assert_eq!(s.settled_calls(), 1);
}
