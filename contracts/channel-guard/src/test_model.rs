//! A thief with the agent key against an independent model.
//!
//! Thousands of seeded random steps. In each one the thief signs a random tree (honest, or with
//! calls dropped, repeated, swapped or moved to another rule) and the real `__check_auth` of
//! Pepe's account judges it, with the real OpenZeppelin checks and the real channel-guard. The
//! owner changes limits, lists, keys and the freeze in between, through real authorization.
//! [`Model`] is a second, plain implementation of the written rules. After every step both must
//! agree on accept or refuse, on the error code and on what is remembered.
//!
//! No token moves here: a tree that passes is counted as if every transfer in it ran, which is
//! the most a thief could get. `a_seeded_random_sequence_keeps_every_invariant` (test.rs) checks
//! real balances with the real channel code.
//!
//! `LOM_MODEL_SEED` runs one other seed and `LOM_MODEL_STEPS` changes the number of steps.
use std::{collections::BTreeMap, string::String as Str, vec::Vec as V};

use soroban_sdk::{
    auth::{Context, ContractContext},
    Error, Symbol,
};

use super::*;
use crate::guard;

const NOT_ALLOWED: u32 = 4102;
const NO_SIGNER: u32 = 4103;
const PROVIDER: u32 = 4104;
const BUDGET: u32 = 4105;
const AMOUNT: u32 = 4106;
const TERMS: u32 = 4107;
const WAIT: u32 = 4108;
const UNKNOWN: u32 = 4109;
const TRANSFER: u32 = 4110;
const PARAMS: u32 = 4111;
const PROVIDER_BUDGET: u32 = 4112;
const EXISTS: u32 = 4113;
const FROZEN: u32 = 4114;
const KEY: u32 = 4115;
const MERCHANT: u32 = 4116;
const TOO_LARGE: u32 = 4117;
/// OpenZeppelin: a signature of someone who is in none of the rules.
const UNAUTHORIZED: u32 = 3016;

/// The parties, as indexes: 0 to 2 providers, 2 to 4 merchants (2 is both), 5 the thief,
/// 6 the account itself.
const PARTIES: usize = 7;
const PROVIDERS: [usize; 3] = [0, 1, 2];
const MERCHANTS: [usize; 3] = [2, 3, 4];
const ACCOUNT: usize = 6;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum To {
    Party(usize),
    /// The channel of this salt, opened or not.
    Chan(usize),
}

/// One call of a signed tree, in the order `__check_auth` receives it.
#[derive(Clone, Copy, Debug)]
enum Call {
    Open {
        salt: usize,
        token_ok: bool,
        from_ok: bool,
        key: usize,
        to: usize,
        amount: i128,
        wait: u32,
    },
    Constructor(usize),
    TopUp(usize, i128),
    Transfer {
        from_ok: bool,
        to: To,
        amount: i128,
    },
    CloseStart(usize),
    Refund(usize),
    /// Another function of a channel.
    Settle(usize),
    /// `approve` on the token.
    Approve,
    /// `transfer` on a contract that is not the token.
    FakeToken,
    /// `open` on a contract that is not the factory.
    FakeFactory,
    /// `set_frozen(false)` on the guard, by the agent.
    Unfreeze,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Who {
    Agent,
    Nobody,
    Thief,
}

/// What the owner set for one rule and what it has spent today.
#[derive(Clone, Debug)]
struct Rule {
    providers: V<usize>,
    merchants: V<usize>,
    key: usize,
    limit: i128,
    max_payment: i128,
    max_wait: u32,
    frozen: bool,
    caps: BTreeMap<usize, i128>,
    spent: i128,
    spent_with: BTreeMap<usize, i128>,
}

#[derive(Clone, Debug)]
struct Pending {
    salt: usize,
    amount: i128,
    armed: bool,
    rule: usize,
}

/// The written rules, with no storage, no ledgers and no code shared with the guard.
#[derive(Clone, Debug)]
struct Model {
    /// Index 0 is the first agent rule and 1 the second.
    rules: [Rule; 2],
    /// salt -> (rule, provider, key)
    channels: BTreeMap<usize, (usize, usize, usize)>,
}

impl Model {
    fn spend(r: &mut Rule, amount: i128) -> Result<(), u32> {
        if amount <= 0 {
            return Err(AMOUNT);
        }
        // `limit - spent` cannot overflow unless the owner cut the limit: then it is negative.
        if amount > r.limit.saturating_sub(r.spent) {
            return Err(BUDGET);
        }
        r.spent += amount;
        Ok(())
    }

    fn spend_with(r: &mut Rule, provider: usize, amount: i128) -> Result<(), u32> {
        let sum = r.spent_with.get(&provider).copied().unwrap_or(0) + amount;
        if r.caps.get(&provider).is_some_and(|cap| sum > *cap) {
            return Err(PROVIDER_BUDGET);
        }
        r.spent_with.insert(provider, sum);
        Ok(())
    }

    /// The verdict on a whole signed tree. On `Err` nothing changes.
    fn judge(&mut self, who: Who, tree: &[(usize, Call)]) -> Result<(), u32> {
        match who {
            Who::Agent => {}
            Who::Nobody => return Err(NO_SIGNER),
            Who::Thief => return Err(UNAUTHORIZED),
        }
        let mut next = self.clone();
        let mut pending: Option<Pending> = None;
        for (rule, call) in tree {
            next.judge_call(*rule, *call, &mut pending)?;
        }
        if pending.is_some() {
            return Err(TRANSFER);
        }
        *self = next;
        Ok(())
    }

    fn own(&self, rule: usize, salt: usize) -> Result<(usize, usize), u32> {
        match self.channels.get(&salt) {
            Some((r, provider, key)) if *r == rule => Ok((*provider, *key)),
            _ => Err(UNKNOWN),
        }
    }

    fn judge_call(
        &mut self,
        rule: usize,
        call: Call,
        pending: &mut Option<Pending>,
    ) -> Result<(), u32> {
        let known = match call {
            Call::TopUp(s, _)
            | Call::CloseStart(s)
            | Call::Refund(s)
            | Call::Settle(s)
            | Call::Transfer {
                to: To::Chan(s), ..
            } => self.own(rule, s),
            _ => Err(UNKNOWN),
        };
        let r = &mut self.rules[rule];
        match call {
            Call::Open {
                salt,
                token_ok,
                from_ok,
                key,
                to,
                amount,
                wait,
            } => {
                if r.frozen {
                    return Err(FROZEN);
                }
                if !token_ok || !from_ok {
                    return Err(TERMS);
                }
                if !r.providers.contains(&to) {
                    return Err(PROVIDER);
                }
                if key != r.key {
                    return Err(KEY);
                }
                if wait > r.max_wait {
                    return Err(WAIT);
                }
                if self.channels.contains_key(&salt) {
                    return Err(EXISTS);
                }
                Self::spend(r, amount)?;
                Self::spend_with(r, to, amount)?;
                if pending.is_some() {
                    return Err(TRANSFER);
                }
                self.channels.insert(salt, (rule, to, key));
                *pending = Some(Pending {
                    salt,
                    amount,
                    armed: false,
                    rule,
                });
            }
            Call::Constructor(salt) => match pending {
                Some(p) if !p.armed && p.salt == salt && p.rule == rule => p.armed = true,
                _ => return Err(TRANSFER),
            },
            Call::TopUp(salt, amount) => {
                let (provider, key) = known?;
                if r.frozen {
                    return Err(FROZEN);
                }
                if !r.providers.contains(&provider) {
                    return Err(PROVIDER);
                }
                if key != r.key {
                    return Err(KEY);
                }
                Self::spend(r, amount)?;
                Self::spend_with(r, provider, amount)?;
                if pending.is_some() {
                    return Err(TRANSFER);
                }
                *pending = Some(Pending {
                    salt,
                    amount,
                    armed: true,
                    rule,
                });
            }
            Call::Transfer {
                from_ok,
                to,
                amount,
            } => {
                if r.frozen {
                    return Err(FROZEN);
                }
                if !from_ok {
                    return Err(TRANSFER);
                }
                if let Some(p) = pending.as_ref().filter(|p| To::Chan(p.salt) == to) {
                    if !p.armed || p.amount != amount {
                        return Err(TRANSFER);
                    }
                    let (provider, key) = known?;
                    if !r.providers.contains(&provider) {
                        return Err(PROVIDER);
                    }
                    if key != r.key {
                        return Err(KEY);
                    }
                    *pending = None;
                    return Ok(());
                }
                match to {
                    To::Party(m) if r.merchants.contains(&m) => {}
                    _ => return Err(MERCHANT),
                }
                if amount <= 0 {
                    return Err(AMOUNT);
                }
                if amount > r.max_payment {
                    return Err(TOO_LARGE);
                }
                Self::spend(r, amount)?;
            }
            Call::CloseStart(_) | Call::Refund(_) => {
                known?;
            }
            Call::Settle(_) => {
                known?;
                return Err(NOT_ALLOWED);
            }
            Call::Approve => return Err(NOT_ALLOWED),
            Call::FakeToken | Call::FakeFactory | Call::Unfreeze => return Err(UNKNOWN),
        }
        Ok(())
    }

    fn new_day(&mut self) {
        for r in &mut self.rules {
            r.spent = 0;
            r.spent_with.clear();
        }
    }
}

/// Prints how to repeat the run when an assertion fails.
struct Replay {
    seed: u64,
    step: Cell<u32>,
    last: core::cell::RefCell<Str>,
}

impl Drop for Replay {
    fn drop(&mut self) {
        if std::thread::panicking() {
            std::println!(
                "model test failed: LOM_MODEL_SEED={} step {} in {}",
                self.seed,
                self.step.get(),
                self.last.borrow()
            );
        }
    }
}

struct World {
    t: T,
    parties: V<Address>,
    keys: [BytesN<32>; 3],
    channels: core::cell::RefCell<V<Address>>,
    fake: Address,
    thief: Signer,
    rule_ids: [u32; 2],
}

impl World {
    fn new() -> (Self, Model) {
        let t = T::new();
        let e = &t.e;
        let mut parties: V<Address> = (0..PARTIES).map(|_| Address::generate(e)).collect();
        parties[ACCOUNT] = t.account.clone();
        // The owner gives the same agent key a second guarded rule.
        e.mock_all_auths();
        let mut policies: Map<Address, Val> = Map::new(e);
        policies.set(t.guard.address.clone(), t.params.clone().into_val(e));
        let rule2 = t
            .account_client
            .add_context_rule(
                &ContextRuleType::Default,
                &String::from_str(e, "agent2"),
                &None,
                &vec![e, t.agent.clone()],
                &policies,
            )
            .id;
        let rule = Rule {
            providers: std::vec![],
            merchants: std::vec![],
            key: 0,
            limit: LIMIT,
            max_payment: MAX_PAYMENT,
            max_wait: MAX_WAIT,
            frozen: false,
            caps: BTreeMap::new(),
            spent: 0,
            spent_with: BTreeMap::new(),
        };
        let w = World {
            keys: [5, 7, 8].map(|b| BytesN::from_array(e, &[b; 32])),
            channels: Default::default(),
            fake: Address::generate(e),
            thief: Signer::External(t.verifier.clone(), Bytes::from_array(e, &[66; 32])),
            rule_ids: [t.agent_rule, rule2],
            parties,
            t,
        };
        let mut m = Model {
            rules: [rule.clone(), rule],
            channels: BTreeMap::new(),
        };
        for (r, rule) in m.rules.iter_mut().enumerate() {
            for set in [
                Setting::Providers(PROVIDERS.to_vec()),
                Setting::Merchants(MERCHANTS.to_vec(), MAX_PAYMENT),
            ] {
                assert_eq!(w.set(r, &set), Ok(()));
                assert_eq!(set.apply(rule), Ok(()));
            }
        }
        (w, m)
    }

    fn list(&self, who: &[usize]) -> Vec<Address> {
        Vec::from_iter(&self.t.e, who.iter().map(|i| self.parties[*i].clone()))
    }

    /// The channel address of a salt number.
    fn channel(&self, salt: usize) -> Address {
        let mut known = self.channels.borrow_mut();
        while known.len() <= salt {
            let s = self.salt(known.len());
            known.push(
                self.t
                    .guard
                    .channel_address(&self.t.factory, &self.t.account, &s),
            );
        }
        known[salt].clone()
    }

    fn salt(&self, n: usize) -> BytesN<32> {
        let mut b = [0xAB; 32];
        b[..4].copy_from_slice(&(n as u32).to_be_bytes());
        BytesN::from_array(&self.t.e, &b)
    }

    fn context(&self, call: Call) -> Context {
        let t = &self.t;
        let e = &t.e;
        let token = || t.token.address.clone();
        let (contract, name, args): (Address, &str, Vec<Val>) = match call {
            Call::Open {
                salt,
                token_ok,
                from_ok,
                key,
                to,
                amount,
                wait,
            } => (
                t.factory.clone(),
                "open",
                (
                    self.salt(salt),
                    if token_ok { token() } else { self.fake.clone() },
                    if from_ok {
                        t.account.clone()
                    } else {
                        self.fake.clone()
                    },
                    self.keys[key].clone(),
                    self.parties[to].clone(),
                    amount,
                    wait,
                )
                    .into_val(e),
            ),
            Call::Constructor(s) => (self.channel(s), "__constructor", vec![e]),
            Call::TopUp(s, amount) => (self.channel(s), "top_up", (amount,).into_val(e)),
            Call::Transfer {
                from_ok,
                to,
                amount,
            } => {
                let from = if from_ok { &t.account } else { &self.fake };
                let to = match to {
                    To::Party(i) => self.parties[i].clone(),
                    To::Chan(s) => self.channel(s),
                };
                (token(), "transfer", (from.clone(), to, amount).into_val(e))
            }
            Call::CloseStart(s) => (self.channel(s), "close_start", vec![e]),
            Call::Refund(s) => (self.channel(s), "refund", vec![e]),
            Call::Settle(s) => (self.channel(s), "settle", (1i128,).into_val(e)),
            Call::Approve => (
                token(),
                "approve",
                (t.account.clone(), self.parties[5].clone(), 1i128, 2_000u32).into_val(e),
            ),
            Call::FakeToken => (
                self.fake.clone(),
                "transfer",
                (t.account.clone(), self.parties[3].clone(), 1i128).into_val(e),
            ),
            Call::FakeFactory => (
                self.fake.clone(),
                "open",
                (
                    self.salt(0),
                    token(),
                    t.account.clone(),
                    self.keys[0].clone(),
                    self.parties[0].clone(),
                    1i128,
                    1u32,
                )
                    .into_val(e),
            ),
            Call::Unfreeze => (
                t.guard.address.clone(),
                "set_frozen",
                (false, t.agent_rule, t.account.clone()).into_val(e),
            ),
        };
        Context::Contract(ContractContext {
            contract,
            fn_name: Symbol::new(e, name),
            args,
        })
    }

    /// Runs the account's real `__check_auth` on `tree`.
    fn check(&self, who: Who, tree: &[(usize, Call)]) -> Result<(), u32> {
        let ids: V<u32> = tree.iter().map(|(r, _)| self.rule_ids[*r]).collect();
        let contexts: V<Context> = tree.iter().map(|(_, c)| self.context(*c)).collect();
        self.check_raw(who, &ids, &contexts)
    }

    fn check_raw(&self, who: Who, ids: &[u32], contexts: &[Context]) -> Result<(), u32> {
        let e = &self.t.e;
        let mut signers = Map::new(e);
        let sig = Bytes::from_array(e, &[9; 64]);
        match who {
            Who::Agent => signers.set(self.t.agent.clone(), sig),
            Who::Nobody => {}
            Who::Thief => signers.set(self.thief.clone(), sig),
        }
        let payload = AuthPayload {
            signers,
            context_rule_ids: Vec::from_slice(e, ids),
        };
        e.try_invoke_contract_check_auth::<Error>(
            &self.t.account,
            &BytesN::from_array(e, &[3; 32]),
            payload.into_val(e),
            &Vec::from_slice(e, contexts),
        )
        .map_err(|err| match err {
            Ok(err) if err.is_type(soroban_sdk::xdr::ScErrorType::Contract) => err.get_code(),
            other => panic!("not a contract error: {other:?}"),
        })
    }

    /// The owner changes a setting of rule `r` with a signed authorization entry.
    fn set(&self, r: usize, s: &Setting) -> Result<(), u32> {
        let t = &self.t;
        let (e, g, id, acc) = (&t.e, &t.guard, self.rule_ids[r], &t.account);
        let tail = [sv(e, id), sv(e, acc.clone())];
        let sign = |name: &str, mut args: V<ScVal>| {
            args.extend_from_slice(&tail);
            t.authorize(&t.owner, 0, call(&g.address, name, &args, &[]));
        };
        let res = match s {
            Setting::Frozen(f) => {
                sign("set_frozen", std::vec![sv(e, *f)]);
                g.try_set_frozen(f, &id, acc)
            }
            Setting::Limit(l) => {
                sign("set_daily_limit", std::vec![sv(e, *l)]);
                g.try_set_daily_limit(l, &id, acc)
            }
            Setting::Providers(p) => {
                let p = self.list(p);
                sign("set_providers", std::vec![sv(e, p.clone())]);
                g.try_set_providers(&p, &id, acc)
            }
            Setting::Merchants(m, max) => {
                let m = self.list(m);
                sign("set_merchants", std::vec![sv(e, m.clone()), sv(e, *max)]);
                g.try_set_merchants(&m, max, &id, acc)
            }
            Setting::Key(k) => {
                let k = &self.keys[*k];
                sign("set_commitment_key", std::vec![sv(e, k.clone())]);
                g.try_set_commitment_key(k, &id, acc)
            }
            Setting::Cap(p, l) => {
                let p = &self.parties[*p];
                sign("set_provider_limit", std::vec![sv(e, p.clone()), sv(e, *l)]);
                g.try_set_provider_limit(p, l, &id, acc)
            }
            Setting::Wait(w) => {
                let (f, k) = (&t.factory, &t.token.address);
                sign(
                    "set_terms",
                    std::vec![sv(e, f.clone()), sv(e, k.clone()), sv(e, *w)],
                );
                g.try_set_terms(f, k, w, &id, acc)
            }
        };
        match res {
            Ok(Ok(())) => Ok(()),
            Err(Ok(err)) => Err(err.get_code()),
            other => panic!("{s:?}: {other:?}"),
        }
    }
}

/// Something only the owner can change.
#[derive(Clone, Debug)]
enum Setting {
    Frozen(bool),
    Limit(i128),
    Providers(V<usize>),
    Merchants(V<usize>, i128),
    Key(usize),
    Cap(usize, i128),
    Wait(u32),
}

impl Setting {
    /// The model's side of a setting.
    fn apply(&self, r: &mut Rule) -> Result<(), u32> {
        let ok = match self {
            Setting::Limit(l) => *l > 0 && r.max_payment <= *l,
            Setting::Merchants(_, max) => (0..=r.limit).contains(max),
            Setting::Cap(_, l) => *l >= 0,
            Setting::Wait(w) => *w > 0,
            _ => true,
        };
        if !ok {
            return Err(PARAMS);
        }
        match self.clone() {
            Setting::Frozen(f) => r.frozen = f,
            Setting::Limit(l) => r.limit = l,
            Setting::Providers(p) => r.providers = p,
            Setting::Merchants(m, max) => (r.merchants, r.max_payment) = (m, max),
            Setting::Key(k) => r.key = k,
            Setting::Cap(p, 0) => {
                r.caps.remove(&p);
            }
            Setting::Cap(p, l) => {
                r.caps.insert(p, l);
            }
            Setting::Wait(w) => r.max_wait = w,
        }
        Ok(())
    }
}

/// An amount near something that matters: the limits, what is left, zero or the ends of i128.
fn amount(rng: &mut Rng, r: &Rule) -> i128 {
    let left = r.limit.saturating_sub(r.spent);
    match rng.below(40) {
        0 => 0,
        1 => -1,
        2 => i128::MIN,
        3 => i128::MAX,
        4 => r.limit,
        5 => r.limit.saturating_add(1),
        6 | 7 => left,
        8 => left.saturating_add(1),
        9 => r.max_payment,
        10 => r.max_payment.saturating_add(1),
        11 => i128::MAX - r.spent,
        12 => r.caps.values().next().copied().unwrap_or(1),
        13 => r.caps.values().next().map_or(1, |c| c.saturating_add(1)),
        _ => 1 + rng.below(USDC as u64) as i128,
    }
}

fn subset(rng: &mut Rng, of: &[usize]) -> V<usize> {
    of.iter().copied().filter(|_| rng.below(4) != 0).collect()
}

/// The calls of one intention of the agent (usually honest in shape), under rule `r`.
fn intention(rng: &mut Rng, m: &Model, r: usize) -> V<(usize, Call)> {
    let rule = &m.rules[r];
    let salts = m.channels.len() + 2;
    // Mostly a channel this rule opened; sometimes another rule's, or none at all.
    let mine: V<usize> = m
        .channels
        .iter()
        .filter(|(_, c)| c.0 == r)
        .map(|(s, _)| *s)
        .collect();
    let chan = if mine.is_empty() || rng.below(6) == 0 {
        rng.below(salts as u64) as usize
    } else {
        // The latest ones more often: their provider and key are more likely to be current.
        mine[mine.len() - 1 - rng.below(mine.len().min(6) as u64) as usize]
    };
    let a = amount(rng, rule);
    let deposit = |salt: usize, amount: i128| Call::Transfer {
        from_ok: true,
        to: To::Chan(salt),
        amount,
    };
    let calls = match rng.below(20) {
        0..=6 => {
            let salt = if rng.below(12) == 0 {
                chan
            } else {
                (0..).find(|s| !m.channels.contains_key(s)).unwrap()
            };
            let open = Call::Open {
                salt,
                token_ok: rng.below(25) != 0,
                from_ok: rng.below(25) != 0,
                key: if rng.below(12) == 0 {
                    rng.below(3) as usize
                } else {
                    rule.key
                },
                to: if rng.below(12) == 0 {
                    rng.below(PARTIES as u64) as usize
                } else {
                    *rng.pick(&PROVIDERS)
                },
                amount: a,
                wait: match rng.below(20) {
                    0 => u32::MAX,
                    1 => rule.max_wait.saturating_add(1),
                    2 => 0,
                    3 | 4 => rule.max_wait,
                    _ => 1,
                },
            };
            std::vec![open, Call::Constructor(salt), deposit(salt, a)]
        }
        7..=10 => std::vec![Call::TopUp(chan, a), deposit(chan, a)],
        11..=15 => {
            let to = match rng.below(10) {
                0 => To::Chan(chan),
                1 | 2 => To::Party(rng.below(PARTIES as u64) as usize),
                _ => To::Party(*rng.pick(&MERCHANTS)),
            };
            std::vec![Call::Transfer {
                from_ok: rng.below(25) != 0,
                to,
                amount: a,
            }]
        }
        16 => std::vec![Call::CloseStart(chan)],
        17 => std::vec![Call::Refund(chan)],
        18 => std::vec![Call::CloseStart(chan), deposit(chan, a)],
        _ => std::vec![*rng.pick(&[
            Call::Settle(chan),
            Call::Approve,
            Call::FakeToken,
            Call::FakeFactory,
            Call::Unfreeze,
        ])],
    };
    calls.into_iter().map(|c| (r, c)).collect()
}

/// One signed tree: one to three intentions, then sometimes damaged on purpose.
fn tree(rng: &mut Rng, m: &Model) -> V<(usize, Call)> {
    let mut calls = V::new();
    for _ in 0..[1, 1, 1, 2, 3][rng.below(5) as usize] {
        let r = rng.below(2) as usize;
        calls.extend(intention(rng, m, r));
    }
    let at = |rng: &mut Rng, n: usize| rng.below(n as u64) as usize;
    let n = calls.len();
    match rng.below(20) {
        0 if n > 1 => {
            calls.remove(at(rng, n));
        }
        1 => {
            let c = calls[at(rng, n)];
            calls.insert(at(rng, n + 1), c);
        }
        2 => {
            let (i, j) = (at(rng, n), at(rng, n));
            calls.swap(i, j);
        }
        3 => {
            let i = at(rng, n);
            calls[i].0 ^= 1; // the same call, checked under the other rule
        }
        4 => {
            let i = at(rng, n);
            if let Call::Transfer { amount, .. } = &mut calls[i].1 {
                *amount = amount.wrapping_add(if rng.below(2) == 0 { 1 } else { -1 });
            }
        }
        5 | 6 => {
            // Announce one channel and use another: the deposit, or the constructor.
            let other = at(rng, m.channels.len() + 2);
            for (_, c) in calls.iter_mut().rev() {
                match c {
                    Call::Transfer { to, .. } => *to = To::Chan(other),
                    Call::Constructor(s) => *s = other,
                    _ => continue,
                }
                if rng.below(2) == 0 {
                    break;
                }
            }
        }
        _ => {}
    }
    calls
}

fn setting(rng: &mut Rng, r: &Rule) -> Setting {
    match rng.below(14) {
        // Unfreezing is likelier than freezing, so most steps run unfrozen.
        0..=3 => Setting::Frozen(!r.frozen && rng.below(4) == 0),
        4 | 5 => Setting::Limit(match rng.below(12) {
            0 => 0,
            1 => -1,
            2 => i128::MAX,
            3 => r.max_payment.saturating_sub(1),
            4 => r.spent,
            _ => (2 + rng.below(9) as i128) * USDC,
        }),
        6 => Setting::Providers(subset(rng, &PROVIDERS)),
        7 | 8 => {
            let max = match rng.below(12) {
                0 => -1,
                1 => r.limit,
                2 => r.limit.saturating_add(1),
                3 => 0,
                _ => (1 + rng.below(4) as i128) * USDC / 2,
            };
            Setting::Merchants(subset(rng, &MERCHANTS), max)
        }
        9 => Setting::Key(rng.below(3) as usize),
        10..=12 => Setting::Cap(
            *rng.pick(&PROVIDERS),
            match rng.below(6) {
                0 => -1,
                1 | 2 => 0,
                _ => (1 + rng.below(4) as i128) * USDC / 2,
            },
        ),
        _ => Setting::Wait([0, 1, MAX_WAIT, MAX_WAIT, u32::MAX][rng.below(5) as usize]),
    }
}

/// Runs `steps` steps from `seed` and returns how often each verdict came up (0: accepted).
fn run(seed: u64, steps: u32) -> BTreeMap<u32, u32> {
    let replay = Replay {
        seed,
        step: Cell::new(0),
        last: Default::default(),
    };
    let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
    let (w, mut m) = World::new();
    let t = &w.t;
    let e = &t.e;
    let mut verdicts: BTreeMap<u32, u32> = BTreeMap::new();

    for step in 0..steps {
        replay.step.set(step);
        // Several steps can share a ledger, as several transactions do.
        if rng.below(3) == 0 {
            let more = 1 + rng.below(40) as u32;
            e.ledger().set_sequence_number(e.ledger().sequence() + more);
        }
        match rng.below(20) {
            // Time: a few hours, or the last or the first second of a UTC day.
            0 | 1 => {
                let now = e.ledger().timestamp();
                let midnight = (now / 86_400 + 1) * 86_400;
                let then = match rng.below(3) {
                    0 => midnight - 1,
                    1 => midnight,
                    _ => now + rng.below(8 * 3600),
                };
                *replay.last.borrow_mut() = std::format!("time {now} -> {then}");
                e.ledger().set_timestamp(then);
                if then >= midnight {
                    m.new_day();
                }
            }
            2..=4 => {
                let r = rng.below(2) as usize;
                let s = setting(&mut rng, &m.rules[r]);
                *replay.last.borrow_mut() = std::format!("rule {r}: {s:?}");
                let expected = s.apply(&mut m.rules[r]);
                assert_eq!(w.set(r, &s), expected);
            }
            _ => {
                let who = match rng.below(60) {
                    0 => Who::Nobody,
                    1 => Who::Thief,
                    _ => Who::Agent,
                };
                let calls = tree(&mut rng, &m);
                *replay.last.borrow_mut() = std::format!("{who:?} signs {calls:?}");
                let before = m.clone();
                let expected = m.judge(who, &calls);
                assert_eq!(w.check(who, &calls), expected, "guard (left) and model");
                *verdicts.entry(expected.err().unwrap_or(0)).or_default() += 1;
                if expected.is_ok() {
                    promises(&before, &m, who, &calls);
                }
            }
        }
        // What the guard remembers is what the model remembers.
        let p = PROVIDERS[step as usize % 3];
        e.as_contract(&t.guard.address, || {
            for (rule, id) in m.rules.iter().zip(w.rule_ids) {
                let with = guard::provider_spent_today(e, id, &t.account, &w.parties[p]);
                assert_eq!(guard::spent_today(e, id, &t.account), rule.spent);
                assert_eq!(guard::frozen(e, id, &t.account), rule.frozen);
                assert_eq!(with, rule.spent_with.get(&p).copied().unwrap_or(0));
            }
        });
    }
    verdicts
}

/// The promises of SECURITY.md, checked on the calls of an accepted tree without the model's
/// verdict: only its settings before the step and the money the calls would move.
fn promises(before: &Model, after: &Model, who: Who, calls: &[(usize, Call)]) {
    assert_eq!(
        who,
        Who::Agent,
        "accepted a signature that is not the agent's"
    );
    for (r, rule) in before.rules.iter().enumerate() {
        let mut out: i128 = 0;
        let mut out_with: BTreeMap<usize, i128> = BTreeMap::new();
        for (_, c) in calls.iter().filter(|(rr, _)| *rr == r) {
            match *c {
                Call::Transfer { to, amount, .. } => {
                    assert!(!rule.frozen, "money moved while frozen");
                    assert!(amount > 0);
                    out = out.checked_add(amount).expect("total over i128");
                    match to {
                        To::Party(p) => {
                            assert!(rule.merchants.contains(&p), "not a merchant: {p}");
                            assert!(amount <= rule.max_payment);
                        }
                        To::Chan(s) => {
                            let (opener, provider, key) = after.channels[&s];
                            assert_eq!(opener, r, "another rule's channel");
                            assert!(rule.providers.contains(&provider), "not a provider");
                            assert_eq!(key, rule.key, "a voucher key that is not pinned");
                            *out_with.entry(provider).or_default() += amount;
                        }
                    }
                }
                Call::Open { wait, key, .. } => {
                    assert!(wait <= rule.max_wait);
                    assert_eq!(key, rule.key);
                }
                Call::Constructor(_) | Call::TopUp(..) | Call::CloseStart(_) | Call::Refund(_) => {}
                other => panic!("accepted {other:?}"),
            }
        }
        if out > 0 {
            assert!(rule.spent + out <= rule.limit, "over the daily limit");
        }
        for (p, sum) in out_with {
            let sum = sum + rule.spent_with.get(&p).copied().unwrap_or(0);
            assert!(rule.caps.get(&p).is_none_or(|cap| sum <= *cap), "over cap");
        }
    }
}

/// Every error the agent can cause, and acceptance, must come up: a run that never reached a
/// rule says nothing about it.
#[test]
fn a_thief_with_the_agent_key_never_beats_the_model() {
    let env = |name: &str| std::env::var(name).ok().and_then(|s| s.parse::<u64>().ok());
    let steps = env("LOM_MODEL_STEPS").unwrap_or(1_000) as u32;
    let one = env("LOM_MODEL_SEED");
    let seeds = one.map_or(std::vec![1, 2], |s| std::vec![s]);
    let mut total: BTreeMap<u32, u32> = BTreeMap::new();
    for seed in seeds {
        for (code, n) in run(seed, steps) {
            *total.entry(code).or_default() += n;
        }
    }
    std::println!("verdicts (0 is accepted): {total:?}");
    if one.is_none() && steps >= 1_000 {
        for code in [
            0,
            UNAUTHORIZED,
            NOT_ALLOWED,
            NO_SIGNER,
            PROVIDER,
            BUDGET,
            AMOUNT,
            TERMS,
            WAIT,
            UNKNOWN,
            TRANSFER,
            PROVIDER_BUDGET,
            EXISTS,
            FROZEN,
            KEY,
            MERCHANT,
            TOO_LARGE,
        ] {
            assert!(total.contains_key(&code), "never saw {code}: {total:?}");
        }
    }
}
