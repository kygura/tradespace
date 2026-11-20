// Optional read of hypertrade's Lab: its long/short/flat stance per core coin (hypertrade docs/AUTORESEARCH.md,
// tool lab_stance). Off until LAB_URL is set. It is a note on the idea, never a weight: the stance is research on
// daily bars and the radar's ideas are intraday dislocations, so it informs the read and changes no score or size.
import type { Fetch } from "./http.ts";
import { getJson } from "./http.ts";
import type { Idea } from "./types.ts";

export type LabSide = "long" | "short" | "flat";
export type LabStance = {
  asset: string;
  asOf: string;
  /** The Lab's daily trend regime the stance was read in. */
  trend: "up" | "range" | "down" | null;
  side: LabSide;
  /** Net mean daily return, in bps, the firing rules of each side earned in this regime; null with none counted. */
  longBps: number | null;
  shortBps: number | null;
  longRules: number;
  shortRules: number;
};
/** The day's stances, so later runs of the same UTC day do not ask again. */
export type LabCache = { day: string; stances: Record<string, LabStance>; error: string | null };
export type IdeaLab = { side: LabSide; fit: "with" | "against" | "neutral"; note: string };

const SIDES = new Set(["long", "short", "flat"]);
const TRENDS = new Set(["up", "range", "down"]);
const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);

/** A lab_stance result, or null when it is not one. */
export function parseStance(raw: unknown): LabStance | null {
  const r = raw as { asset?: unknown; asOf?: unknown; trend?: unknown; side?: unknown; long?: { meanDailyBps?: unknown; counted?: unknown }; short?: { meanDailyBps?: unknown; counted?: unknown } } | null;
  if (!r || typeof r.asset !== "string" || typeof r.asOf !== "string" || typeof r.side !== "string" || !SIDES.has(r.side) || !r.long || !r.short) return null;
  return {
    asset: r.asset.toUpperCase(),
    asOf: r.asOf,
    trend: typeof r.trend === "string" && TRENDS.has(r.trend) ? (r.trend as LabStance["trend"]) : null,
    side: r.side as LabSide,
    longBps: num(r.long.meanDailyBps),
    shortBps: num(r.short.meanDailyBps),
    longRules: num(r.long.counted) ?? 0,
    shortRules: num(r.short.counted) ?? 0,
  };
}

/** The Lab stance for the coins, once per UTC day. Never throws; a failure keeps the last stances. `venues.lab` says where it came from. */
export async function readLab(prev: LabCache | null, coins: string[], f: Fetch, now: number, env: Record<string, string | undefined>, venues: Record<string, string>): Promise<LabCache | null> {
  const base = env.LAB_URL?.trim().replace(/\/+$/, "");
  if (!base) {
    venues.lab = "off";
    return prev;
  }
  const day = new Date(now).toISOString().slice(0, 10);
  if (prev && prev.day === day && !prev.error) {
    venues.lab = `cached ${day}`;
    return prev;
  }
  const headers: Record<string, string> = { "content-type": "application/json", "x-lab-source": "tradespace" };
  if (env.LAB_API_TOKEN) headers.authorization = `Bearer ${env.LAB_API_TOKEN}`;
  const stances: Record<string, LabStance> = {};
  const errors: string[] = [];
  for (const coin of coins) {
    try {
      const res = await getJson<{ ok?: boolean; result?: unknown; error?: string }>(`${base}/api/lab/tools/lab_stance`, { method: "POST", headers, body: JSON.stringify({ asset: coin }) }, f);
      const s = res.ok ? parseStance(res.result) : null;
      if (s) stances[coin] = s;
      else errors.push(`${coin}: ${res.error ?? "unreadable answer"}`);
    } catch (err) {
      errors.push(`${coin}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const error = errors.length ? errors.join("; ") : null;
  venues.lab = error ?? "ok";
  return { day, stances: { ...(error ? prev?.stances : {}), ...stances }, error };
}

const bps = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(1)} bps/day`;

/** How an idea sits against the Lab's stance for its coin; undefined when the Lab has none for it. */
export function ideaLab(idea: Pick<Idea, "coin" | "side">, cache: LabCache | null): IdeaLab | undefined {
  const s = cache?.stances[idea.coin];
  if (!s) return undefined;
  const fit: IdeaLab["fit"] = s.side === "flat" ? "neutral" : s.side === idea.side ? "with" : "against";
  const edge = s.side === "long" ? s.longBps : s.side === "short" ? s.shortBps : null;
  const n = s.side === "long" ? s.longRules : s.shortRules;
  const where = s.trend ? ` in a ${s.trend === "range" ? "ranging" : `${s.trend}trending`} market` : "";
  const note =
    s.side === "flat"
      ? `Lab ${s.asOf}: no firing rule pays on either side${where}`
      : `Lab ${s.asOf}: ${s.side} pays${where}${edge != null ? ` (${bps(edge)}, ${n} rule${n === 1 ? "" : "s"})` : ""}, this idea is ${fit} it`;
  return { side: s.side, fit, note };
}
