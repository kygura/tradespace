// Where the signals live: one folder of this repository, one file per fired signal, committed through GitHub's REST API.
//
//   signals/<YYYY-MM-DD>/<HHMMSS>-<COIN>-<kind>.json   (UTC) the event, the coin's snapshot and the regime at that tick.
//                  Written only when a signal fires; a quiet tick writes nothing.
//   narratives/<slug>.json   open and resolved narratives (src/watch/narratives.ts), written by research and the
//                  routine, read every tick.
//   radar/zones.json, radar/config.json, radar/desk-accounts.json, radar/assets.json   the settings, edited by commit (by Claude or by hand)
//                  and read every tick; a bad or missing file keeps the last good one.
//
// Both on the default branch. No other branch, no database.
//
// Reads: with RADAR_GITHUB_TOKEN through the API, as before. Without it, RADAR_PUBLIC_READ=1 reads the same files from
// the public repo with no token: the branch's head commit from the API (no auth, at most once per
// RADAR_PUBLIC_READ_CACHE, default 5m, so well inside the 60 calls an hour GitHub allows an address), then each file
// from raw.githubusercontent.com at that commit, and a folder's listing from the API once per commit. Both are cached
// per commit, so a tick between commits costs at most one call. Without either, the readers use the copy deployed with
// the code. Writes (signal files) always need the token.
import type { Fetch } from "../http.ts";
import { formatTimeframe, tfEnv } from "../timeframe.ts";
import type { Line, RadarEvent, WatchState, Zone, ZonesFile } from "./types.ts";

type Env = Record<string, string | undefined>;

export type GhConfig = { repo: string; token: string; branch: string; dir: string };

const repoOf = (env: Env) => env.RADAR_REPO?.trim() || "kygura/tradespace";
const branchOf = (env: Env) => env.RADAR_BRANCH?.trim() || "main";

export function ghConfig(env: Env): GhConfig | null {
  // Only its own variable: a GITHUB_TOKEN that happens to be in the environment must never make a dev run publish.
  const token = env.RADAR_GITHUB_TOKEN?.trim();
  if (!token) return null;
  return { repo: repoOf(env), token, branch: branchOf(env), dir: env.RADAR_SIGNALS_DIR?.trim() || "signals" };
}

/** How settings and narratives are read from GitHub: with the token, or with none (`token: null`, the public repo).
 * `cacheMin` is how long a public read trusts the head commit it last saw; `now` is for tests. */
export type GhRead = { repo: string; branch: string; token: string | null; cacheMin?: number; now?: () => number };

export const PUBLIC_READ_CACHE_DEFAULT_MIN = 5;

/** The read side: the token when there is one, else the public repo when RADAR_PUBLIC_READ=1, else null (the readers use
 * the deployed copy). */
export function ghReadConfig(env: Env): GhRead | null {
  const gh = ghConfig(env);
  if (gh) return { repo: gh.repo, branch: gh.branch, token: gh.token };
  if (env.RADAR_PUBLIC_READ?.trim() !== "1") return null;
  return { repo: repoOf(env), branch: branchOf(env), token: null, cacheMin: tfEnv(env, ["RADAR_PUBLIC_READ_CACHE"], PUBLIC_READ_CACHE_DEFAULT_MIN, 1, 60) };
}

/** "github main" or "github main without a token, 5m cache": where a read came from, for notes and logs. */
export const ghReadLabel = (r: GhRead) => (r.token ? `github ${r.branch}` : `github ${r.branch} without a token, ${formatTimeframe(r.cacheMin ?? PUBLIC_READ_CACHE_DEFAULT_MIN)} cache`);

const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";

type ReadCfg = Pick<GhRead, "repo" | "cacheMin" | "now"> & { token: string | null };
type DirEntry = { name: string; path: string; sha: string };

/** The public reads' cache, one per fetch function (so tests with their own fake fetch never share one). */
type PublicCache = { heads: Map<string, { at: number; sha: string }>; files: Map<string, string | null>; dirs: Map<string, DirEntry[]> };
const publicCaches = new WeakMap<Fetch, PublicCache>();
const cacheFor = (f: Fetch): PublicCache => {
  let c = publicCaches.get(f);
  if (!c) publicCaches.set(f, (c = { heads: new Map(), files: new Map(), dirs: new Map() }));
  // Keyed by commit, so old entries are only memory: start over past a few hundred.
  if (c.files.size > 500) c.files.clear();
  if (c.dirs.size > 100) c.dirs.clear();
  return c;
};

/** The branch's head commit, re-asked at most once per cacheMin. A failed ask keeps the last commit seen (and waits
 * cacheMin before asking again, so a rate limit is not hammered); with none seen it throws. */
async function headSha(cfg: ReadCfg, branch: string, f: Fetch): Promise<string> {
  const c = cacheFor(f);
  const key = `${cfg.repo}@${branch}`;
  const now = (cfg.now ?? Date.now)();
  const hit = c.heads.get(key);
  if (hit && now - hit.at < (cfg.cacheMin ?? PUBLIC_READ_CACHE_DEFAULT_MIN) * 60_000) return hit.sha;
  try {
    const r = await f(`${API}/repos/${cfg.repo}/commits/${encodeURIComponent(branch)}`, {
      headers: { accept: "application/vnd.github.sha", "x-github-api-version": "2022-11-28" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!r.ok) throw new Error(`github ${r.status} reading the head of ${branch}`);
    const sha = (await r.text()).trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`github: no commit sha for ${branch}`);
    c.heads.set(key, { at: now, sha });
    return sha;
  } catch (err) {
    if (!hit) throw err;
    c.heads.set(key, { at: now, sha: hit.sha });
    return hit.sha;
  }
}

async function publicFile(cfg: ReadCfg, branch: string, path: string, f: Fetch): Promise<string | null> {
  const sha = await headSha(cfg, branch, f);
  const c = cacheFor(f);
  const key = `${cfg.repo}@${sha}:${path}`;
  if (c.files.has(key)) return c.files.get(key)!;
  const r = await f(`${RAW}/${cfg.repo}/${sha}/${path}`, { signal: AbortSignal.timeout(20_000) });
  if (r.status !== 404 && !r.ok) throw new Error(`github ${r.status} reading ${branch}:${path}`);
  const text = r.status === 404 ? null : await r.text();
  c.files.set(key, text);
  return text;
}

async function publicDir(cfg: ReadCfg, branch: string, path: string, f: Fetch): Promise<DirEntry[]> {
  const sha = await headSha(cfg, branch, f);
  const c = cacheFor(f);
  const key = `${cfg.repo}@${sha}:${path}`;
  const hit = c.dirs.get(key);
  if (hit) return hit;
  const r = await f(`${API}/repos/${cfg.repo}/contents/${path}?ref=${sha}`, {
    headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    signal: AbortSignal.timeout(20_000),
  });
  if (r.status !== 404 && !r.ok) throw new Error(`github ${r.status} listing ${branch}:${path}`);
  const rows = r.status === 404 ? [] : ((await r.json()) as Array<{ name: string; path: string; sha: string; type: string }>);
  const list = Array.isArray(rows) ? rows.filter((x) => x.type === "file").map(({ name, path, sha }) => ({ name, path, sha })) : [];
  c.dirs.set(key, list);
  return list;
}

/** A file's text on a branch, or null when it is not there. */
export async function readFile(cfg: ReadCfg, branch: string, path: string, f: Fetch = fetch): Promise<string | null> {
  if (!cfg.token) return publicFile(cfg, branch, path, f);
  const r = await f(`${API}/repos/${cfg.repo}/contents/${path}?ref=${encodeURIComponent(branch)}`, {
    headers: { authorization: `Bearer ${cfg.token}`, accept: "application/vnd.github.raw", "x-github-api-version": "2022-11-28" },
    signal: AbortSignal.timeout(20_000),
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`github ${r.status} reading ${branch}:${path}`);
  return r.text();
}

/** The files directly in a folder on a branch (name, path, sha), or [] when the folder is not there. */
export async function listDir(cfg: ReadCfg, branch: string, path: string, f: Fetch = fetch): Promise<DirEntry[]> {
  if (!cfg.token) return publicDir(cfg, branch, path, f);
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
    zones.push({ id: z.id, coin: z.coin, label: z.label, lo: z.lo, hi: z.hi, side: z.side, ...(order ? { order } : {}), ...(str(z.sweepOdds) ? { sweepOdds: z.sweepOdds } : {}), ...(str(z.overshoot) ? { overshoot: z.overshoot } : {}), ...(typeof z.note === "string" ? { note: z.note.slice(0, 300) } : {}), ...(str(z.validUntil) ? { validUntil: z.validUntil } : {}) });
  }
  const lines: Line[] = [];
  for (const l of Array.isArray(raw.lines) ? (raw.lines as Array<Record<string, any>>) : []) {
    const ok = str(l?.id) && str(l.coin) && str(l.label) && num(l.px) && (l.when === "close_above" || l.when === "close_below") && ["1h", "4h", "1d"].includes(l.tf);
    if (!ok) {
      dropped.push(`line ${String(l?.id)}`);
      continue;
    }
    lines.push({ id: l.id, coin: l.coin, label: l.label, px: l.px, when: l.when, tf: l.tf, ...(str(l.validUntil) ? { validUntil: l.validUntil } : {}) });
  }
  return { file: { updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : undefined, zones, lines }, dropped };
}

/** How long a zone or line stands after the file's updatedAt when it names no end of its own. */
export const ZONE_MAX_AGE_MS = 7 * 24 * 3_600_000;

/** The zones and lines that still stand at `now`: a drawn level is a view of one market on one day, so it lapses at its
 * `validUntil`, or a week after the file was written. One with neither date does not stand. Pure. */
export function liveZones(file: ZonesFile, now: number): ZonesFile {
  const written = Date.parse(file.updatedAt ?? "");
  const live = (x: { validUntil?: string }) => {
    const until = x.validUntil ? Date.parse(x.validUntil) : written + ZONE_MAX_AGE_MS;
    return Number.isFinite(until) && now < until;
  };
  return { ...file, zones: file.zones.filter(live), lines: (file.lines ?? []).filter(live) };
}

export const EVENTS_KEEP_MS = 7 * 24 * 3_600_000;
export const EVENTS_KEEP_MAX = 2_000;

/** Rolling event log: new first, 7 days, at most 2,000. */
export const rollEvents = (prev: RadarEvent[], fresh: RadarEvent[], now: number) =>
  [...fresh, ...prev].filter((e) => now - Date.parse(e.t) <= EVENTS_KEEP_MS).slice(0, EVENTS_KEEP_MAX);

/** The state as stored: the OI ring trimmed to what the next tick needs. */
export const stateJson = (s: WatchState) => JSON.stringify(s);
