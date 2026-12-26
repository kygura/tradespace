// A phone's fingerprint reader for tests: an ES256 key and the WebAuthn answers it gives, made as a browser would.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

const b64 = (b: Buffer) => b.toString("base64url");
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest();

/** `uv`: whether the owner was checked (fingerprint or PIN), not just present. */
export function authenticator(origin: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const id = randomBytes(32);
  const rp = sha(new URL(origin).hostname);
  let count = 0;
  const data = (flags: number) => {
    const n = Buffer.alloc(4);
    n.writeUInt32BE(++count);
    return Buffer.concat([rp, Buffer.from([flags]), n]);
  };
  const client = (type: string, challenge: string, at = origin) => Buffer.from(JSON.stringify({ type, challenge, origin: at, crossOrigin: false }));
  const text = (s: string) => Buffer.concat([Buffer.from([0x60 + s.length]), Buffer.from(s)]);
  return {
    id: b64(id),
    create(options: { challenge: string }) {
      const cose = Buffer.concat([Buffer.from("a5010203262001215820", "hex"), Buffer.from(jwk.x!, "base64url"), Buffer.from("225820", "hex"), Buffer.from(jwk.y!, "base64url")]);
      const auth = Buffer.concat([data(0x45), Buffer.alloc(16), Buffer.from([0, id.length]), id, cose]);
      const attestation = Buffer.concat([Buffer.from([0xa3]), text("fmt"), text("none"), text("attStmt"), Buffer.from([0xa0]), text("authData"), Buffer.from([0x58, auth.length]), auth]);
      return { id: b64(id), rawId: b64(id), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64(client("webauthn.create", options.challenge)), attestationObject: b64(attestation), transports: ["internal"] } };
    },
    get(options: { challenge: string }, o: { uv?: boolean; origin?: string } = {}) {
      const auth = data(o.uv === false ? 0x01 : 0x05);
      const c = client("webauthn.get", options.challenge, o.origin);
      return { id: b64(id), rawId: b64(id), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64(c), authenticatorData: b64(auth), signature: b64(sign("sha256", Buffer.concat([auth, sha(c)]), privateKey)) } };
    },
  };
}
