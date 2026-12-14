// Prints "ownerSecretHex ownerPublicHex agentSecretHex agentPublicHex".
import { generateKeyPairSync } from "node:crypto";

function ed25519() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const sk = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const pk = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return [Buffer.from(sk).toString("hex"), Buffer.from(pk).toString("hex")];
}

console.log([...ed25519(), ...ed25519()].join(" "));
