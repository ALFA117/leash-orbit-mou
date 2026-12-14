/** Standalone provider: `pnpm provider` (WebSocket on PORT, default 8787). */
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { Keypair } from "@stellar/stellar-sdk";
import { loadDeployment, loadSecrets, need } from "../lib/config.ts";
import { Provider } from "./provider.ts";

const dep = loadDeployment();
const provider = new Provider(dep, Keypair.fromSecret(need(loadSecrets(), "PROVIDER_SECRET")), {
  onVoucher: (v, tokens) => console.log(`voucher +${tokens} tok  total ${Number(v.amount) / 1e7} USDC  ${v.channel.slice(0, 8)}…`),
  onReject: (ch, reason) => console.log(`rejected ${ch.slice(0, 8)}…: ${reason}`),
  onCashed: (ch, amount, tx) => console.log(`Pepe started a close on ${ch.slice(0, 8)}…: cashed ${Number(amount) / 1e7} USDC in ${tx.hash}`),
});
provider.watch();

const port = Number(process.env.PORT ?? 8787);
const http = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  try {
    if (req.method === "GET" && url.pathname === "/channels") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(provider.channels()));
    } else if (req.method === "POST" && url.pathname === "/close") {
      const tx = await provider.close(url.searchParams.get("channel") ?? "");
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(tx));
    } else res.writeHead(404).end();
  } catch (e) {
    res.writeHead(400).end((e as Error).message);
  }
});
new WebSocketServer({ server: http }).on("connection", (ws) => provider.handle(ws));
http.listen(port, () => console.log(`provider ${provider.address} on ws://localhost:${port}  model: ${provider.llm.name}`));
