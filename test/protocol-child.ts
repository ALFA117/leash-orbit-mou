/**
 * Child process for protocol-chaos.test.ts, so a side can really die (SIGKILL) in the middle of an answer.
 *   node --import tsx test/protocol-child.ts pepe <url> <channel> <step>     dies at <step>
 *   node --import tsx test/protocol-child.ts provider <channel state, JSON>  prints its URL, then "voucher <amount>" for each one
 * LEASH_DATA_DIR says where its files are; CHILD_SECRET is a test key made by the parent. Not a test file itself.
 */
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { WebSocketServer } from "ws";
import { Pepe } from "../src/agent/pepe.ts";
import type { AgentActors } from "../src/lib/actors.ts";
import { type ChannelState, CommitmentSigner } from "../src/lib/channel.ts";
import type { Deployment } from "../src/lib/config.ts";
import { Provider } from "../src/provider/provider.ts";
import { words } from "./protocol-harness.ts";

const [role, ...args] = process.argv.slice(2) as [string, ...string[]];
const secret = process.env.CHILD_SECRET!;
const die = () => process.kill(process.pid, "SIGKILL");

if (role === "pepe") {
  const [url, channel, step] = args as [string, string, string];
  const commitment = new CommitmentSigner(secret);
  const pepe = new Pepe({ sb: { passphrase: Networks.TESTNET }, dep: { provider: "G" }, commitment } as unknown as AgentActors);
  const raise = pepe.book.raiseSigned.bind(pepe.book);
  let texts = 0;
  let saves = 0;
  let sent = 0;
  pepe.book.raiseSigned = (c, amount, carried) => {
    if (step === "before-save" && ++saves === 3) die();
    raise(c, amount, carried);
    if (step === "saved-not-sent" && ++saves === 3) die();
  };
  await pepe.ask(url, pepe.book.get(channel)!, "hi", 100, {
    onText: () => void (step === "text-not-signed" && ++texts === 3 && die()),
    onVoucher: () => void (step === "voucher-sent" && ++sent === 3 && die()),
  });
  // Every step above is in the middle: getting here means the step never came.
  process.exit(3);
} else {
  const s = JSON.parse(args[0]!) as Record<string, string>;
  const key = Keypair.fromSecret(secret);
  const state = { ...s, deposited: BigInt(s.deposited!), withdrawn: 0n, balance: BigInt(s.deposited!), refundWaitingPeriod: 12, wasmHash: "code" } as unknown as ChannelState;
  const dep = { usdc: s.token, provider: key.publicKey(), rpcUrl: "https://rpc.invalid", networkPassphrase: Networks.TESTNET, channelWasmHash: "code" } as unknown as Deployment;
  const p = new Provider(dep, key, { onVoucher: (v) => console.log(`voucher ${v.amount}`) }, words(1, 1), async () => state);
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  wss.on("connection", (ws) => p.handle(ws));
  wss.on("listening", () => console.log(`url ws://127.0.0.1:${(wss.address() as { port: number }).port}`));
}
