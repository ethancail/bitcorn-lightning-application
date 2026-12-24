// A passkey made of plain code, for the chain checks only: it answers the way a
// browser would, with no device, screen or person behind it.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { toWebAuthnAccount } from "viem/account-abstraction";
import type { Hex } from "viem";

export function softPasskey(rpId = "wallet.test") {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const id = randomBytes(16).toString("base64url");
  const account = toWebAuthnAccount({
    credential: { id, publicKey: `0x${Buffer.from(jwk.x!, "base64url").toString("hex")}${Buffer.from(jwk.y!, "base64url").toString("hex")}` as Hex },
    rpId,
    getFn: async (options) => {
      const challenge = Buffer.from((options as any).publicKey.challenge).toString("base64url");
      const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: `https://${rpId}`, crossOrigin: false }));
      // Flags 0x05: user present and verified.
      const authenticatorData = Buffer.concat([createHash("sha256").update(rpId).digest(), Buffer.from([0x05, 0, 0, 0, 0])]);
      const signature = sign("sha256", Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]), privateKey);
      return { id, type: "public-key", response: { clientDataJSON, authenticatorData, signature } } as never;
    },
  });
  return account;
}
