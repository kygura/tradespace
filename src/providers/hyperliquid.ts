// Hyperliquid: an agent wallet's key (the site calls it an API wallet). It trades for one account and, in the official
// SDK's words, "does not have permission to transfer or withdraw funds". A main wallet's key looks the same and can move
// everything, so only a key Hyperliquid itself calls an agent is taken. The key never leaves the server: the check sends
// its public address.
import { HlApi, hlBase, ownerKey, ownerOf, readMoney } from "../hyperliquid/api.ts";
import { observe } from "../hyperliquid/floor.ts";
import { FLOOR_PCT, hlDeskId } from "../hyperliquid/ids.ts";
import { addressOf, isWalletKey } from "../hyperliquid/sign.ts";
import { CheckError, type Provider } from "./types.ts";

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export const hyperliquid: Provider = {
  id: "hyperliquid",
  name: "Hyperliquid",
  secret: "HYPERLIQUID_AGENT_KEY",
  recognise: isWalletKey,
  async check(key, d) {
    const info = async (body: Record<string, unknown>): Promise<unknown> => {
      try {
        const r = await d.fetch(`${hlBase(d.env)}/info`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
        if (r.ok) return await r.json();
      } catch {
        // said below
      }
      throw new CheckError("Hyperliquid did not answer, so this key could not be checked. It was not saved. Try again in a minute.");
    };
    const agent = addressOf(key);
    const role = (await info({ type: "userRole", user: agent })) as { role?: string; data?: { user?: string } } | null;
    const owner = role?.data?.user?.toLowerCase();
    if (role?.role !== "agent" || !owner || !/^0x[0-9a-f]{40}$/.test(owner)) {
      if (role?.role === "missing") throw new CheckError("Hyperliquid doesn't know this key. Approve the API wallet on Hyperliquid first, or make a new one if it expired. It was not saved.");
      throw new CheckError("This is not an API wallet's key. It looks like a main wallet's private key, which can move all your funds, so it was not saved. Make an API wallet on Hyperliquid and paste that key instead.");
    }
    const [money, listed] = await Promise.all([readMoney(new HlApi(key, d.env, d.fetch, 0), owner).catch((e: Error) => e), info({ type: "extraAgents", user: owner })]);
    if (money instanceof Error) throw new CheckError(/not supported/.test(money.message) ? `${money.message}. The key was not saved.` : "Hyperliquid did not give this account's value, so it can't be watched. The key was not saved. Try again in a minute.");
    const until = (Array.isArray(listed) ? (listed as Array<{ address?: string; validUntil?: number }>) : []).find((a) => a.address?.toLowerCase() === agent)?.validUntil;
    return {
      accounts: [{ id: hlDeskId(owner), label: `Hyperliquid ${short(owner)}`, balance: money.equity }],
      can: ["Read this account’s positions and orders", "Place and cancel orders on it", "It can’t withdraw or transfer funds"],
      notes: [`Nothing new opens there once the account has lost ${FLOOR_PCT.default}%, until you reset it. You can change the figure after saving.`, until ? `The key expires on ${new Date(until).toISOString().slice(0, 10)}. Make a new one before then.` : "Hyperliquid did not say when this key expires."],
    };
  },
  floorOf: async (key, d) => {
    const owner = await d.kv.get(ownerKey(new HlApi(key, d.env, fetch)));
    return typeof owner === "string" ? hlDeskId(owner) : null;
  },
  async begin(key, d) {
    const api = new HlApi(key, d.env, d.fetch, 0);
    const owner = await ownerOf(api, d.kv);
    await observe(d.kv, hlDeskId(owner), api, owner, d.now);
  },
  steps: ["Open Hyperliquid’s API page and connect your wallet.", "Give the API wallet a name, generate it and authorise it.", "Copy the API wallet’s private key, not your main wallet’s, and paste it here."],
  link: "https://app.hyperliquid.xyz/API",
};
