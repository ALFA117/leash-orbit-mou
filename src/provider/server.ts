/** Standalone provider: `pnpm provider` (WebSocket on PORT, default 8787). */
import { Keypair } from "@stellar/stellar-sdk";
import { loadDeployment, loadSecrets, need } from "../lib/config.ts";
import { pickLlm } from "../lib/llm.ts";
import { createProviderServer } from "./listen.ts";
import { Provider } from "./provider.ts";

const dep = loadDeployment();
const provider = new Provider(dep, Keypair.fromSecret(need(loadSecrets("provider"), "PROVIDER_SECRET")), {
  onVoucher: (v, tokens) => console.log(`voucher +${tokens} tok  total ${Number(v.amount) / 1e7} USDC  ${v.channel.slice(0, 8)}…`),
  onReject: (ch, reason) => console.log(`rejected ${ch.slice(0, 8)}…: ${reason}`),
  onCashed: (ch, amount, tx) => console.log(`Pepe started a close on ${ch.slice(0, 8)}…: cashed ${Number(amount) / 1e7} USDC in ${tx.hash}`),
}, await pickLlm());
provider.watch();

const port = Number(process.env.PORT ?? 8787);
// Agents may connect from other machines; the routes that list or close channels answer this machine only.
createProviderServer(provider).listen(port, () => console.log(`provider ${provider.address} on ws://localhost:${port}  model: ${provider.llm.name}`));
