// A Hyperliquid key in the paste box (src/providers/hyperliquid.ts) and its signature (src/hyperliquid/sign.ts), against
// a fake Hyperliquid. Keys are made up per run.
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { addressOf, isWalletKey, signAction } from "../src/hyperliquid/sign.ts";
import { hyperliquid } from "../src/providers/hyperliquid.ts";

const newKey = () => randomBytes(32).toString("hex");
const OWNER = `0x${"ab".repeat(20)}`;

function hl(key: string, role: unknown, o: { until?: number; down?: boolean } = {}) {
  const sent: string[] = [];
  const f = (async (_u: string, init?: RequestInit) => {
    sent.push(String(init?.body));
    if (o.down) throw new Error(`closed ${key}`);
    const b = JSON.parse(String(init?.body));
    if (b.type === "userRole") return Response.json(role);
    if (b.type === "extraAgents") return Response.json([{ name: "x", address: addressOf(key), validUntil: o.until }]);
    if (b.type === "userAbstraction") return Response.json("disabled");
    return Response.json({ marginSummary: { accountValue: "1234.5" }, assetPositions: [], time: 1 });
  }) as unknown as typeof fetch;
  return { sent, check: () => hyperliquid.check(key, { env: {}, fetch: f, now: 0 }) };
}
const refusal = async (p: Promise<unknown>) => p.then(() => "accepted", (e: Error) => e.message);

describe("the check", () => {
  test("an agent's key finds its own account; only public addresses are sent", async () => {
    const key = newKey();
    const x = hl(key, { role: "agent", data: { user: OWNER } }, { until: Date.UTC(2027, 4, 1) });
    const r = await x.check();
    expect(r.accounts).toEqual([{ id: "hl-abababab", label: "Hyperliquid 0xabab…abab", balance: 1234.5 }]);
    expect(r.notes.join()).toContain("2027-05-01");
    expect(r.notes.join()).toContain("lost 10%");
    expect(x.sent[0]).toContain(addressOf(key));
    expect(x.sent.join()).not.toContain(key);
  });
  test("a main wallet, vault, sub-account or odd answer is refused, and nothing about it is read", async () => {
    for (const role of [{ role: "user" }, { role: "vault" }, { role: "subAccount", data: { master: OWNER } }, { role: "agent" }, { role: "agent", data: { user: "x" } }, null, {}]) {
      const x = hl(newKey(), role);
      expect([role, await refusal(x.check())]).toEqual([role, expect.stringContaining("can move all your funds, so it was not saved")]);
      expect(x.sent).toHaveLength(1);
    }
  });
  test("an unknown key, or no answer, is refused without naming the key", async () => {
    const key = newKey();
    expect(await refusal(hl(key, { role: "missing" }).check())).toContain("doesn't know this key");
    const down = await refusal(hl(key, null, { down: true }).check());
    expect(down).toContain("did not answer");
    expect(down).not.toContain(key);
  });
  test("its shape: 64 hex digits, with or without 0x, that are a real key", () => {
    const key = newKey();
    expect([key, `0x${key}`, key.slice(1), "0".repeat(64), `pk_live_${key}`].map((k) => hyperliquid.recognise(k))).toEqual([true, true, false, false, false]);
  });
});

describe("the signature", () => {
  test("a key's address is the standard one", () => {
    expect(addressOf(`${"0".repeat(63)}1`)).toBe("0x7e5f4552091a69125d5dfcb7b8c2659029395bdf");
    expect(isWalletKey("f".repeat(64))).toBe(false);
  });
  test("every part of the request is signed", () => {
    const key = newKey();
    const o = { action: { type: "cancel", cancels: [{ a: 1, o: 2 }] }, nonce: 1_700_000_000_000, testnet: true };
    const all = [o, { ...o, nonce: o.nonce + 1 }, { ...o, testnet: false }, { ...o, vault: OWNER }, { ...o, expiresAfter: 5 }, { ...o, action: { ...o.action, cancels: [{ a: 1, o: 3 }] } }].map((x) => signAction(key, x).r);
    expect(new Set(all).size).toBe(all.length);
    expect(signAction(key, o)).toEqual(signAction(`0x${key}`, o));
  });
});
