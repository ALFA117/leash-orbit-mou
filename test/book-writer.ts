/**
 * Child process for pepe-book.test.ts: writes `n` channels of its own into one
 * book, and raises one shared channel's signed amount to 1..n, as a second Pepe would.
 *   node --import tsx test/book-writer.ts <file> <provider> <n> <shared channel>
 */
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { ChannelBook } from "../src/agent/book.ts";

const [file, provider, count, shared] = process.argv.slice(2) as [string, string, string, string];
const book = new ChannelBook(file);
book.put({ channel: shared, provider: "shared", commitmentPublicHex: "", signed: "0", status: "open", createdAt: 1 });
for (let i = 1; i <= Number(count); i++) {
  const channel = StrKey.encodeContract(Buffer.from(Keypair.random().rawPublicKey()));
  book.put({ channel, provider, commitmentPublicHex: "", signed: String(i), status: "open", createdAt: Date.now() });
  book.raiseSigned(shared, BigInt(i));
}
