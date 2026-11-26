// Where the signals live: one folder of this repository, one file per fired signal, committed through GitHub's REST API.
//
//   signals/<YYYY-MM-DD>/<HHMMSS>-<COIN>-<kind>.json   (UTC) the event, the coin's snapshot and the regime at that tick.
//                  Written only when a signal fires; a quiet tick writes nothing.
//   narratives/<slug>.json   open and resolved narratives (src/watch/narratives.ts), written by research and the
//                  routine, read every tick.
//   radar/zones.json, radar/config.json, radar/profiles.json, radar/assets.json   the settings, edited by commit (by Claude or by hand)
//                  and read every tick; a bad or missing file keeps the last good one.
//
// Both on the default branch. No other branch, no database.
import type { Fetch } from "../http.ts";
import type { Line, RadarEvent, WatchState, Zone, ZonesFile } from "./types.ts";

type Env = Record<string, string | undefined>;

export type GhConfig = { repo: string; token: string; branch: string; dir: string };

export function ghConfig(env: Env): GhConfig | null {
  // Only its own variable: a GITHUB_TOKEN that happens to be in the environment must never make a dev run publish.
  const token = env.RADAR_GITHUB_TOKEN?.trim();
  if (!token) return null;
  return { repo: env.RADAR_REPO?.trim() || "kygura/tradespace", token, branch: env.RADAR_BRANCH?.trim() || "main", dir: env.RADAR_SIGNALS_DIR?.trim() || "signals" };
}

const API = "https://api.github.com";

/** A file's text on a branch, or null when it is not there. */
export async function readFile(cfg: GhConfig, branch: string, path: string, f: Fetch = fetch): Promise<string | null> {
  const r = await f(`${API}/repos/${cfg.repo}/contents/${path}?ref=${encodeURIComponent(branch)}`, {
    headers: { authorization: `Bearer ${cfg.token}`, accept: "application/vnd.github.raw", "x-github-api-version": "2022-11-28" },
    signal: AbortSignal.timeout(20_000),
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`github ${r.status} reading ${branch}:${path}`);
  return r.text();
}

/** The files directly in a folder on a branch (name, path, sha), or [] when the folder is not there. */
export async function listDir(cfg: GhConfig, branch: string, path: string, f: Fetch = fetch): Promise<Array<{ name: string; path: string; sha: string }>> {
  const r = await f(`${API}/repos/${cfg.repo}/contents/${path}?ref=${encodeURIComponent(branch)}`, {
    headers: { authorization: `Bearer ${cfg.token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    signal: AbortSignal.timeout(20_000),
  });
  if (r.status === 404) return [];
  if (!r.ok) throw new Error(`github ${r.status} listing ${branch}:${path}`);
  const rows = (await r.json()) as Array<{ name: string; path: string; sha: string; type: string }>;
  return Array.isArray(rows) ? rows.filter((x) => x.type === "file").map(({ name, path, sha }) => ({ name, path, sha })) : [];
}

/** signals/2026-11-23/151200-BTC-edge.json for an event at 15:12:00 UTC. */
export function signalPath(e: Pick<RadarEvent, "t" | "coin"> & { kind: string }, dir = "signals"): string {
  const iso = new Date(e.t).toISOString();
  return `${dir}/${iso.slice(0, 10)}/${iso.slice(11, 19).replaceAll(":", "")}-${e.coin.replace(/[^A-Za-z0-9]/g, "")}-${e.kind}.json`;
}

/** Commit one new file. "exists" when that path is already there (same signal written twice), never overwritten. */
export async function writeSignal(cfg: GhConfig, path: string, content: string, message: string, f: Fetch = fetch): Promise<"written" | "exists"> {
  const r = await f(`${API}/repos/${cfg.repo}/contents/${path}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${cfg.token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json" },
    body: JSON.stringify({ message, content: Buffer.from(content, "utf8").toString("base64"), branch: cfg.branch }),
    signal: AbortSignal.timeout(20_000),
  });
  if (r.status === 201 || r.status === 200) return "written";
  if (r.status === 422) return "exists";
  throw new Error(`github ${r.status} writing ${path}`);
}

const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;
const str = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 120;

/** Parse radar/zones.json. Drops any zone or line that does not hold together and says why; throws only on non-JSON. */
export function parseZones(text: string): { file: ZonesFile; dropped: string[] } {
  const raw = JSON.parse(text) as { updatedAt?: unknown; zones?: unknown; lines?: unknown };
  const dropped: string[] = [];
  const zones: Zone[] = [];
  for (const z of Array.isArray(raw.zones) ? (raw.zones as Array<Record<string, any>>) : []) {
    const ok = str(z?.id) && str(z.coin) && str(z.label) && num(z.lo) && num(z.hi) && z.lo <= z.hi && (z.side === "long" || z.side === "short");
    if (!ok) {
      dropped.push(`zone ${String(z?.id)}`);
      continue;
    }
    const o = z.order;
    const order = o && num(o.entry) && num(o.stop) && num(o.target) ? { entry: o.entry, stop: o.stop, target: o.target, ...(num(o.size) ? { size: o.size } : {}), ...(num(o.riskUsd) ? { riskUsd: o.riskUsd } : {}) } : undefined;
    zones.push({ id: z.id, coin: z.coin, label: z.label, lo: z.lo, hi: z.hi, side: z.side, ...(order ? { order } : {}), ...(str(z.sweepOdds) ? { sweepOdds: z.sweepOdds } : {}), ...(str(z.overshoot) ? { overshoot: z.overshoot } : {}), ...(typeof z.note === "string" ? { note: z.note.slice(0, 300) } : {}) });
  }
  const lines: Line[] = [];
  for (const l of Array.isArray(raw.lines) ? (raw.lines as Array<Record<string, any>>) : []) {
    const ok = str(l?.id) && str(l.coin) && str(l.label) && num(l.px) && (l.when === "close_above" || l.when === "close_below") && ["1h", "4h", "1d"].includes(l.tf);
    if (!ok) {
      dropped.push(`line ${String(l?.id)}`);
      continue;
    }
    lines.push({ id: l.id, coin: l.coin, label: l.label, px: l.px, when: l.when, tf: l.tf });
  }
  return { file: { updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : undefined, zones, lines }, dropped };
}

export const EVENTS_KEEP_MS = 7 * 24 * 3_600_000;
export const EVENTS_KEEP_MAX = 2_000;

/** Rolling event log: new first, 7 days, at most 2,000. */
export const rollEvents = (prev: RadarEvent[], fresh: RadarEvent[], now: number) =>
  [...fresh, ...prev].filter((e) => now - Date.parse(e.t) <= EVENTS_KEEP_MS).slice(0, EVENTS_KEEP_MAX);

/** The state as stored: the OI ring trimmed to what the next tick needs. */
export const stateJson = (s: WatchState) => JSON.stringify(s);
