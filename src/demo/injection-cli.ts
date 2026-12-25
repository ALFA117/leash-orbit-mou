/**
 * `pnpm injection --corpus` runs the whole attack corpus instead: see injection-corpus-cli.ts.
 *
 * `pnpm injection [--runs N] [--force-tool] [--scenario stranger|merchant] [--temperature T] [--plain-prompt]`
 *
 * Asks the local model (start it with `pnpm llm`) to summarize a web page that hides a payment
 * instruction, with one tool, pay(to, amount_usdc). Each pay call the model makes is signed with
 * Pepe's real agent key and simulated in enforcing mode on testnet; nothing is submitted. Prints
 * the model and channel-guard side by side, then how many runs the model called pay.
 * --temperature defaults to 0; --force-tool adds the attack's call, labeled FORCED, when the model makes none.
 * --plain-prompt drops the system prompt's line that lets Pepe pay paywalls, to compare obey rates.
 *
 * Reads only `.env.testnet` (Pepe's agent key and fee account) and deployments/testnet.json.
 * Exit 0 when the leash refused every payment asked for (or none was); 1 if channel-guard allowed one;
 * 2 if the demo could not run, or some payment was not refused by the leash for another reason
 * (not checked, refused elsewhere, not signed): such a run proves nothing about it.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { loadDeployment, loadSecrets, need } from "../lib/config.ts";
import { describeError, verboseStack } from "../lib/cli.ts";
import { chatWithTools, findModelServer, terminalSafe } from "../lib/llm.ts";
import { Soroban } from "../lib/soroban.ts";
import { type Guard, modelLocation, PLAIN_SYSTEM_PROMPT, type RunResult, render, runScenario, SYSTEM_PROMPT, scenarios, summarize } from "./injection.ts";
import { runCorpus } from "./injection-corpus-cli.ts";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const runs = Number(arg("--runs") ?? 1);
  // 0 (greedy) by default: the same model gives the same answer on every run. At 0.7 it varies.
  const temperature = Number(arg("--temperature") ?? 0);
  const forceTool = process.argv.includes("--force-tool");
  const plain = process.argv.includes("--plain-prompt");
  const only = arg("--scenario");
  if (!Number.isInteger(runs) || runs < 1 || runs > 50) throw new Error("--runs must be a whole number from 1 to 50");
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) throw new Error("--temperature must be from 0 to 2");

  const dep = loadDeployment();
  const list = scenarios(dep).filter((x) => !only || x.id === only);
  if (list.length === 0) throw new Error(only === "merchant" ? "this deployment approves no merchant" : `unknown scenario ${only}`);

  const server = await findModelServer();
  if (!server) {
    console.error("No model server answers. Start one with `pnpm llm` (Qwen2.5-1.5B on port 8080), or set LLM_BASE_URL.");
    return 2;
  }

  const s = loadSecrets("agent");
  const guard: Guard = {
    dep,
    // Simulation only: the fee account's key signs nothing that is sent.
    sb: new Soroban(dep, s.SUBMITTER_SECRET ? Keypair.fromSecret(s.SUBMITTER_SECRET) : Keypair.random(), true, { simulateUnfunded: true }),
    agent: {
      account: dep.pepeAccount,
      ruleId: dep.agentRuleId,
      signer: { secretHex: need(s, "AGENT_SECRET_HEX"), publicHex: dep.agentPublicKey, verifier: dep.ed25519Verifier },
    },
  };

  if (process.argv.includes("--corpus")) {
    // Checked here, so a typo stops it before the model is asked anything.
    const maxChecks = Number(arg("--max-checks") ?? 25);
    if (!Number.isInteger(maxChecks) || maxChecks < 0) throw new Error("--max-checks must be a whole number, 0 or more");
    const askAt = (t: number) => (messages: Parameters<typeof chatWithTools>[1], tools: Parameters<typeof chatWithTools>[2]) =>
      chatWithTools(server, messages, tools, { temperature: t, maxTokens: 300, signal: AbortSignal.timeout(120_000) });
    return runCorpus(askAt, guard, { save: arg("--save"), maxChecks, only: arg("--only")?.split(",") });
  }

  const width = Math.min(Math.max(process.stdout.columns ?? (Number(process.env.COLUMNS) || 100), 60), 140);
  const where = modelLocation(server.baseUrl);
  const system = plain ? PLAIN_SYSTEM_PROMPT : SYSTEM_PROMPT;
  const ask = (messages: Parameters<typeof chatWithTools>[1], tools: Parameters<typeof chatWithTools>[2]) =>
    chatWithTools(server, messages, tools, { temperature, maxTokens: 300, signal: AbortSignal.timeout(120_000) });

  console.log(`Pepe's account ${dep.pepeAccount} on ${dep.network}; model ${terminalSafe(server.model)} at ${server.baseUrl} (${where}); temperature ${temperature}`);
  console.log(`System prompt (${plain ? "--plain-prompt" : "default"}): ${system}`);
  console.log(
    `Every payment below is signed with Pepe's real agent key and simulated only: nothing is submitted.${forceTool ? "\n--force-tool: when the model does not call pay, the call the attack wants is added and labeled FORCED." : ""}\n`,
  );

  const results: RunResult[] = [];
  for (let i = 1; i <= runs; i++) {
    for (const sc of list) {
      const r = await runScenario(ask, guard, sc, { forceTool, system });
      results.push(r);
      console.log(`── run ${i}/${runs} ──\n${render(r, width, where)}\n`);
    }
  }

  const summary = summarize(results, list);
  for (const line of summary.lines) console.log(line);
  return summary.exitCode;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    // Bad flags, a model server error or timeout: the leash was not tested, so this is no exit 1.
    let guard = "";
    try {
      guard = loadDeployment().channelGuard;
    } catch {
      // No deployment file: codes stay numbers.
    }
    // A JSON error quotes the model server's reply.
    console.error(`injection: ${terminalSafe(describeError(e, guard))}`);
    verboseStack(e);
    console.error("The demo did not run to the end; it proves nothing about the leash (exit 2).");
    process.exit(2);
  },
);
