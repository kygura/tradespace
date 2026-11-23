// Where the feed lives: two branches of this repository, written through GitHub's REST API.
//
//   radar-data     written only by the watch: radar/latest.json (the snapshot, regime, last 24h of events, venue
//                  health), radar/events.json (7 days of events), radar/history.json (24h of compact rows) and
//                  radar/state.json (the machine state, so a restart without a volume picks up where it was). Each
//                  tick replaces the branch with one parentless commit, so the branch never grows a history.
//   radar-control  written only by the interpretation layer (Claude) or by hand: radar/zones.json (zones and lines),
//                  radar/config.json (thresholds and the wake) and radar/profiles.json (account profiles). Read every
//                  tick; a bad or missing file keeps the last good one.
//
// Two branches so the force-updated data commit can never overwrite a control edit made a second earlier. The same data
// is served by the watch's own API (api.ts); the branch is the export for readers that can only reach GitHub.
import type { Fetch } from "../http.ts";
import type { Line, RadarEvent, WatchState, Zone, ZonesFile } from "./types.ts";

type Env = Record<string, string | undefined>;

export type GhConfig = { repo: string; token: string; dataBranch: string; controlBranch: string };

export function ghConfig(env: Env): GhConfig | null {
  // Only its own variable: a GITHUB_TOKEN that happens to be in the environment must never make a dev run publish.
  const token = env.RADAR_GITHUB_TOKEN?.trim();
  if (!token) return null;
  return { repo: env.RADAR_REPO?.trim() || "kygura/tradespace", token, dataBranch: env.RADAR_DATA_BRANCH?.trim() || "radar-data", controlBranch: env.RADAR_CONTROL_BRANCH?.trim() || "radar-control" };
}

const API = "https://api.github.com";

async function gh<T>(cfg: GhConfig, path: string, init: RequestInit, f: Fetch): Promise<{ status: number; body: T | null }> {
  const r = await f(`${API}/repos/${cfg.repo}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${cfg.token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await r.text();
  let body: T | null = null;
  try {
    body = text ? (JSON.parse(text) as T) : null;
  } catch {
    body = null;
  }
  return { status: r.status, body };
}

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

/** Replace the data branch with one parentless commit holding `files`. */
export async function publishFiles(cfg: GhConfig, files: Record<string, string>, message: string, f: Fetch = fetch): Promise<string> {
  const tree = await gh<{ sha: string }>(cfg, "/git/trees", { method: "POST", body: JSON.stringify({ tree: Object.entries(files).map(([path, content]) => ({ path, mode: "100644", type: "blob", content })) }) }, f);
  if (tree.status !== 201 || !tree.body) throw new Error(`github ${tree.status} creating tree`);
  const commit = await gh<{ sha: string }>(cfg, "/git/commits", { method: "POST", body: JSON.stringify({ message, tree: tree.body.sha, parents: [] }) }, f);
  if (commit.status !== 201 || !commit.body) throw new Error(`github ${commit.status} creating commit`);
  const sha = commit.body.sha;
  const upd = await gh(cfg, `/git/refs/heads/${cfg.dataBranch}`, { method: "PATCH", body: JSON.stringify({ sha, force: true }) }, f);
  if (upd.status === 200) return sha;
  const created = await gh(cfg, "/git/refs", { method: "POST", body: JSON.stringify({ ref: `refs/heads/${cfg.dataBranch}`, sha }) }, f);
  if (created.status !== 201) throw new Error(`github ${upd.status}/${created.status} moving ${cfg.dataBranch}`);
  return sha;
}

/** Create `branch` from the default branch when it is missing, so the reader can commit settings with no setup step. */
export async function ensureBranch(cfg: GhConfig, branch: string, f: Fetch = fetch): Promise<"exists" | "created"> {
  const got = await gh(cfg, `/git/ref/heads/${encodeURIComponent(branch)}`, { method: "GET" }, f);
  if (got.status === 200) return "exists";
  if (got.status !== 404) throw new Error(`github ${got.status} reading ${branch}`);
  const repo = await gh<{ default_branch: string }>(cfg, "", { method: "GET" }, f);
  const base = repo.body?.default_branch ?? "main";
  const head = await gh<{ object: { sha: string } }>(cfg, `/git/ref/heads/${encodeURIComponent(base)}`, { method: "GET" }, f);
  if (head.status !== 200 || !head.body) throw new Error(`github ${head.status} reading ${base}`);
  const made = await gh(cfg, "/git/refs", { method: "POST", body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: head.body.object.sha }) }, f);
  if (made.status === 201 || made.status === 422) return "created"; // 422: made a moment ago by someone else
  throw new Error(`github ${made.status} creating ${branch}`);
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
