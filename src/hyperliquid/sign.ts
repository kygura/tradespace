// Signing a Hyperliquid order with an agent wallet's key, as the official Python SDK does it (hyperliquid/utils/signing.py,
// read 26 Dec 2026): keccak(msgpack(action) + nonce + vault + expiry), wrapped in an "Agent" EIP-712 message. The field
// order inside an action is part of what is signed. Only trading actions are signed here: nothing in this file can sign a
// withdrawal or a transfer, which use another scheme.
import { encode } from "@msgpack/msgpack";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

const KEY = /^(?:0x)?([0-9a-f]{64})$/i;
const keyBytes = (key: string): Uint8Array => {
  const m = KEY.exec(key);
  if (!m) throw new Error("not a wallet key");
  return hexToBytes(m[1]!.toLowerCase());
};
export const isWalletKey = (key: string): boolean => KEY.test(key) && secp256k1.utils.isValidSecretKey(keyBytes(key));

/** The public address of a key, lower case (Hyperliquid's docs advise lower case before signing and sending). */
export const addressOf = (key: string): string => `0x${bytesToHex(keccak_256(secp256k1.getPublicKey(keyBytes(key), false).slice(1)).slice(12))}`;

const uint = (n: number, bytes: number): Uint8Array => {
  const out = new Uint8Array(bytes);
  let x = BigInt(n);
  for (let i = bytes - 1; i >= 0; i--, x >>= 8n) out[i] = Number(x & 0xffn);
  return out;
};
const hash = (s: string) => keccak_256(utf8ToBytes(s));

const DOMAIN = keccak_256(concatBytes(hash("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"), hash("Exchange"), hash("1"), uint(1337, 32), new Uint8Array(32)));
const AGENT = hash("Agent(string source,bytes32 connectionId)");

export type Signature = { r: string; s: string; v: number };

export function signAction(key: string, o: { action: unknown; nonce: number; testnet: boolean; vault?: string | null; expiresAfter?: number }): Signature {
  const connection = keccak_256(
    concatBytes(
      encode(o.action),
      uint(o.nonce, 8),
      o.vault ? concatBytes(new Uint8Array([1]), hexToBytes(o.vault.replace(/^0x/, "").toLowerCase())) : new Uint8Array([0]),
      o.expiresAfter == null ? new Uint8Array() : concatBytes(new Uint8Array([0]), uint(o.expiresAfter, 8)),
    ),
  );
  const digest = keccak_256(concatBytes(new Uint8Array([0x19, 0x01]), DOMAIN, keccak_256(concatBytes(AGENT, hash(o.testnet ? "b" : "a"), connection))));
  const sig = secp256k1.sign(digest, keyBytes(key), { prehash: false, format: "recovered" });
  return { r: `0x${bytesToHex(sig.slice(1, 33))}`, s: `0x${bytesToHex(sig.slice(33, 65))}`, v: 27 + sig[0]! };
}
