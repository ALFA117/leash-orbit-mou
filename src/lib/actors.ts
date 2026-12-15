import { Keypair } from "@stellar/stellar-sdk";
import { loadDeployment, loadSecrets, need, type Deployment } from "./config.ts";
import { Soroban, type SmartAccountAuth } from "./soroban.ts";

/** Everything Pepe needs to run. No owner key and no provider key. */
export interface AgentActors {
  dep: Deployment;
  /** Pays network fees for Pepe's transactions; never a signer on the account. */
  sb: Soroban;
  /** Pepe acting through rule 1 (agent), on channel-guard's leash. */
  agent: SmartAccountAuth;
}

/** The demo plays every role on one machine, so it loads every key. A real deployment would not. */
export interface Actors extends AgentActors {
  /** The human acting through rule 0 (owner). */
  owner: SmartAccountAuth;
  provider: Keypair;
  /** Second provider, if the owner approved one (pnpm approve-provider). */
  provider2?: Keypair;
}

export function loadAgent(): AgentActors {
  const dep = loadDeployment();
  const s = loadSecrets("agent");
  return {
    dep,
    sb: new Soroban(dep, Keypair.fromSecret(need(s, "SUBMITTER_SECRET"))),
    agent: {
      account: dep.pepeAccount,
      ruleId: dep.agentRuleId,
      signer: { secretHex: need(s, "AGENT_SECRET_HEX"), publicHex: dep.agentPublicKey, verifier: dep.ed25519Verifier },
    },
  };
}

export function loadActors(): Actors {
  const base = loadAgent();
  const { dep } = base;
  const s = loadSecrets("owner", "provider");
  return {
    ...base,
    owner: {
      account: dep.pepeAccount,
      ruleId: dep.ownerRuleId,
      signer: { secretHex: need(s, "OWNER_SECRET_HEX"), publicHex: dep.ownerPublicKey, verifier: dep.ed25519Verifier },
    },
    provider: Keypair.fromSecret(need(s, "PROVIDER_SECRET")),
    provider2: dep.provider2 && s.PROVIDER2_SECRET ? Keypair.fromSecret(s.PROVIDER2_SECRET) : undefined,
  };
}
