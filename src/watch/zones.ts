// The zones the watch measures distance and sweeps against: the entries of the setups that are live in the inbox right
// now (src/desk/inbox.ts), read each tick. No zone, order or level is kept in a file. A setup without an expiry, or past
// it, gives none, and nor does a plan of the model's that nobody armed: the watch would wake a run for every one. Pure.
import { LIVE_STATES } from "../desk/inbox-store.ts";
import type { ManualSetup } from "../desk/inbox.ts";
import type { Asset } from "./assets.ts";
import type { Zone } from "./types.ts";

export type ZoneSetup = Pick<ManualSetup, "id" | "state" | "coin" | "side" | "entries" | "trigger" | "timeframe" | "createdAt" | "levelsAt" | "expiresAt" | "plan">;

export function setupZones(items: readonly ZoneSetup[], assets: readonly Pick<Asset, "symbol" | "hl">[], now: number): Zone[] {
  return items.flatMap((s) => {
    if (!LIVE_STATES.includes(s.state) || (s.plan && s.state === "logged") || !s.expiresAt || !(now < Date.parse(s.expiresAt))) return [];
    const px = s.entries.length ? s.entries : s.trigger ? [s.trigger.level] : [];
    if (!px.length) return [];
    const c = s.coin.toUpperCase();
    const coin = assets.find((a) => a.symbol === c || a.hl.toUpperCase() === c)?.symbol ?? c;
    return [{ id: s.id, coin, label: `setup ${s.id}`, lo: Math.min(...px), hi: Math.max(...px), side: s.side, timeframe: s.timeframe ?? null, setAt: s.levelsAt ?? s.createdAt, validUntil: s.expiresAt }];
  });
}
