// The trapped-side map on the desk's store, so the agent API (GET /api/v1/coins/:coin/forced, MCP forced_flow), the
// desk page and the routine can read what the watch last measured. One key, overwritten by the watch: only when a
// coin's trapped side, breaking state or pressure kinds moved, or once an hour, so a quiet market costs no commands.
import type { Kv } from "../journal/store.ts";
import { InputError } from "../core/risk.ts";
import type { ForcedFlow } from "./forced.ts";
import type { CoinSnapshot } from "./types.ts";

export const FORCED_KEY = "watch:forced";
/** With nothing moving, the stored map is still refreshed this often (its distances drift with price). */
export const FORCED_REFRESH_MS = 60 * 60_000;

export type ForcedMap = { at: string; coins: Record<string, ForcedFlow> };

/** What a change has to touch for the map to be written before the hourly refresh. */
export function forcedSignature(coins: Record<string, ForcedFlow>): string {
  return Object.keys(coins)
    .sort()
    .map((c) => {
      const f = coins[c]!;
      return `${c}:${f.trappedSide}:${f.breaking ? 1 : 0}:${Math.round(f.crowding * 10)}:${f.evidence.length}:${[...new Set(f.pressure.map((p) => p.kind))].sort().join(",")}`;
    })
    .join("|");
}

/** The watch's writer: remembers what it last wrote in memory (a restart writes once). */
export class ForcedWriter {
  #sig = "";
  #at = -Infinity;

  /** The map from this tick's snapshots, when one is due. Returns a log line. */
  async write(kv: Kv, snaps: Record<string, CoinSnapshot>, now: number): Promise<string> {
    const coins: Record<string, ForcedFlow> = {};
    for (const [c, s] of Object.entries(snaps)) if (s.forced) coins[c] = s.forced;
    const sig = forcedSignature(coins);
    if (sig === this.#sig && now - this.#at < FORCED_REFRESH_MS) return "unchanged";
    await kv.set(FORCED_KEY, { at: new Date(now).toISOString(), coins } satisfies ForcedMap);
    const moved = sig !== this.#sig;
    this.#sig = sig;
    this.#at = now;
    const trapped = Object.values(coins).filter((f) => f.trappedSide !== "none");
    return `${moved ? "written" : "refreshed"}: ${trapped.length} trapped, ${trapped.filter((f) => f.breaking).length} breaking`;
  }
}

export async function readForcedMap(kv: Kv): Promise<ForcedMap | null> {
  const v = (await kv.get(FORCED_KEY)) as ForcedMap | null;
  return v && typeof v === "object" && v.coins ? v : null;
}

/** forced_flow: one coin's map, or every coin's when `coin` is absent. */
export async function forcedRead(kv: Kv, args: Record<string, unknown>): Promise<unknown> {
  const map = await readForcedMap(kv);
  const raw = args.coin;
  if (raw === undefined || raw === null || raw === "") return { at: map?.at ?? null, coins: map?.coins ?? {} };
  if (typeof raw !== "string") throw new InputError("coin: a coin symbol, e.g. BTC");
  const coin = raw.trim().toUpperCase();
  const f = map?.coins[coin] ?? null;
  return { at: map?.at ?? null, coin, forced: f, ...(f ? {} : { note: map ? `no map for ${coin} (the watch does not follow it, or its data did not answer)` : "no map yet (the watch has not written one)" }) };
}
