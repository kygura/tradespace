// Hyperliquid: an agent wallet's key (the site calls it an API wallet). It trades for one account and, in the official
// SDK's words, "does not have permission to transfer or withdraw funds". A main wallet's key looks the same and can move
// everything, so only a key Hyperliquid itself calls an agent is taken. The key never leaves the server: the check sends
// its public address.
import { addressOf, isWalletKey } from "../hyperliquid/sign.ts";
import { CheckError, type Provider } from "./types.ts";

export const HL_INFO = "https://api.hyperliquid.xyz/info";
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/** The desk's id for a Hyperliquid account. */
export const hlDeskId = (address: string) => `hl-${address.slice(-8).toLowerCase()}`;

export const hyperliquid: Provider = {
  id: "hyperliquid",
  name: "Hyperliquid",
  secret: "HYPERLIQUID_AGENT_KEY",
  recognise: isWalletKey,
  async check(key, d) {
    const info = async (body: Record<string, unknown>): Promise<unknown> => {
      try {
        const r = await d.fetch(HL_INFO, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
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
    const [state, listed] = await Promise.all([info({ type: "clearinghouseState", user: owner }), info({ type: "extraAgents", user: owner })]);
    const value = Number((state as { marginSummary?: { accountValue?: string } } | null)?.marginSummary?.accountValue ?? NaN);
    const until = (Array.isArray(listed) ? (listed as Array<{ address?: string; validUntil?: number }>) : []).find((a) => a.address?.toLowerCase() === agent)?.validUntil;
    return {
      accounts: [{ id: hlDeskId(owner), label: `Hyperliquid ${short(owner)}`, balance: Number.isFinite(value) ? value : null }],
      can: ["Read this account’s positions and orders", "Place and cancel orders on it", "It can’t withdraw or transfer funds"],
      notes: [until ? `The key expires on ${new Date(until).toISOString().slice(0, 10)}. Make a new one before then.` : "Hyperliquid did not say when this key expires."],
    };
  },
  steps: ["Open Hyperliquid’s API page and connect your wallet.", "Give the API wallet a name, generate it and authorise it.", "Copy the API wallet’s private key, not your main wallet’s, and paste it here."],
  link: "https://app.hyperliquid.xyz/API",
};
