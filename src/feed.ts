// The Trading Desk feed: each run's ideas and the executor's plan for every one of them go to a Supabase table the
// Trading Desk page reads ("Today" screen), and the executor's settings can come from the page instead of repo
// variables. Both are off unless SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set (repo variable + secret).
//
// The page can only tighten or retune the executor: it never sees or sets PROPR_LIVE, PROPR_API_KEY or
// PROPR_ACCOUNT_ID, and its "paused" switch can only turn the kill switch on.
import type { Fetch } from "./http.ts";
import type { Report } from "./types.ts";

type Env = Record<string, string | undefined>;

export type FeedTarget = { url: string; key: string };

/** The Supabase project to talk to, or null when the feed is off. Only https *.supabase.co hosts, so the key can't
 * be sent anywhere else by a typo in the variable. */
export function feedTarget(env: Env): FeedTarget | null {
  const raw = env.SUPABASE_URL?.trim();
  const key = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!raw || !key) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || !/^[a-z0-9-]+\.supabase\.co$/i.test(u.hostname)) return null;
  return { url: `https://${u.hostname}`, key };
}

const headers = (t: FeedTarget) => ({ apikey: t.key, authorization: `Bearer ${t.key}`, "content-type": "application/json" });
const scrubKey = (s: string, t: FeedTarget) => s.split(t.key).join("***");

/** What the page may set, the env variable it maps to, and its range (the executor clamps again on read). */
const NUMERIC: Array<{ field: string; env: string; lo: number; hi: number; int?: boolean }> = [
  { field: "riskPct", env: "PROPR_RISK_PCT", lo: 0.05, hi: 1 },
  { field: "leverage", env: "PROPR_LEVERAGE", lo: 1, hi: 10 },
  { field: "highRiskPct", env: "PROPR_HIGH_CONVICTION_RISK_PCT", lo: 0.05, hi: 1 },
  { field: "highLeverage", env: "PROPR_HIGH_CONVICTION_LEVERAGE", lo: 1, hi: 10 },
  { field: "rungs", env: "PROPR_LADDER_RUNGS", lo: 1, hi: 20, int: true },
  { field: "ladderLeverage", env: "PROPR_LADDER_LEVERAGE", lo: 0.05, hi: 10 },
  { field: "ttlHours", env: "PROPR_LADDER_TTL_HOURS", lo: 1, hi: 24 },
  { field: "maxEntriesPerDay", env: "PROPR_MAX_ENTRIES_PER_DAY", lo: 0, hi: 3, int: true },
];

/** The page's settings row as env overrides. Unknown fields and bad values are dropped, never guessed. */
export function settingsToEnv(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const s = raw as Record<string, unknown>;
  for (const k of NUMERIC) {
    const v = s[k.field];
    if (v == null || v === "") continue;
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
    if (!Number.isFinite(n)) continue;
    const c = Math.min(k.hi, Math.max(k.lo, k.int ? Math.floor(n) : n));
    out[k.env] = String(c);
  }
  if (s.ladderLeverageMode === "total" || s.ladderLeverageMode === "per_rung") out.PROPR_LADDER_LEVERAGE_MODE = s.ladderLeverageMode;
  if (s.firstAtMarket === false) out.PROPR_LADDER_FIRST_AT_MARKET = "false";
  if (s.paused === true) out.PROPR_KILL = "true";
  return out;
}

/** Repo env with the page's settings on top. The page can only turn the kill switch on, never off, and never touches
 * the live flag, key or account. */
export function mergeSettings(env: Env, page: Record<string, string>): Env {
  const merged: Env = { ...env, ...page };
  if (env.PROPR_KILL?.trim()) merged.PROPR_KILL = env.PROPR_KILL;
  if (page.PROPR_KILL === "true") merged.PROPR_KILL = "true";
  for (const k of ["PROPR_LIVE", "PROPR_API_KEY", "PROPR_ACCOUNT_ID", "PROPR_API_URL"]) merged[k] = env[k];
  return merged;
}

export type PageSettings = { env: Record<string, string>; updatedAt: string | null; note: string };

/** Reads the page's settings row. Any failure means repo variables only, and says why. */
export async function fetchPageSettings(env: Env, f: Fetch = fetch): Promise<PageSettings> {
  const t = feedTarget(env);
  if (!t) return { env: {}, updatedAt: null, note: "repo variables (feed off)" };
  try {
    const r = await f(`${t.url}/rest/v1/perp_radar_settings?id=eq.1&select=settings,updated_at`, {
      headers: headers(t),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) return { env: {}, updatedAt: null, note: `repo variables (settings unreadable: ${r.status})` };
    const rows = (await r.json()) as Array<{ settings?: unknown; updated_at?: string }>;
    const row = rows[0];
    if (!row) return { env: {}, updatedAt: null, note: "repo variables (no settings saved on the page)" };
    const e = settingsToEnv(row.settings);
    return { env: e, updatedAt: row.updated_at ?? null, note: Object.keys(e).length ? `page settings (saved ${row.updated_at ?? "?"})` : "repo variables (page settings empty)" };
  } catch (err) {
    return { env: {}, updatedAt: null, note: `repo variables (settings unreadable: ${scrubKey(err instanceof Error ? err.message : String(err), t)})` };
  }
}

/** The slice of a report the page shows: ideas, a short watch list, the executor's block and the features of the
 * coins those mention (not the whole universe). */
export function feedRow(report: Report, settingsNote: string) {
  const watch = report.watch.slice(0, 8);
  const coins = new Set([...report.ideas.map((i) => i.coin), ...watch.map((w) => w.coin)]);
  const features: Record<string, unknown> = {};
  for (const c of coins) {
    const f = report.features[c];
    if (f) features[c] = { mark: f.mark, atr1h: f.atr1h, ret24hPct: f.ret24hPct, fundingApr: f.fundingApr, oiChg24h: f.oiChg24h, oiUsd: f.oiUsd, dayVolumeUsd: f.dayVolumeUsd, hi24h: f.hi24h, lo24h: f.lo24h, range72h: f.range72h };
  }
  return {
    generated_at: report.generatedAt,
    mode: report.execution?.mode ?? null,
    report: { generatedAt: report.generatedAt, venues: report.venues, ideas: report.ideas, watch, features, execution: report.execution ?? null, settings: settingsNote, regime: regimeRow(report) },
  };
}

/** The regime as the page shows it: the market read and one compact line per core coin (no history arrays). */
export function regimeRow(report: Report) {
  const m = report.regime;
  if (!m) return null;
  const assets: Record<string, unknown> = {};
  for (const [c, a] of Object.entries(m.assets))
    assets[c] = {
      label: a.label,
      since: a.since,
      close: a.close,
      range: a.range ? { lo: a.range.lo, hi: a.range.hi, pos: Math.round(a.range.pos * 1000) / 1000, zone: a.range.zone, ageDays: a.range.ageDays, widthPct: Math.round(a.range.widthPct) } : null,
      leg: a.swings.leg,
      medianLegPct: a.swings.medianLegPct,
      medianLegDays: a.swings.medianLegDays,
      changeRisk: a.changeRisk,
      summary: a.summary,
    };
  return { asOf: m.asOf, label: m.label, zone: m.zone, lead: m.lead, changeRisk: m.changeRisk, stance: m.stance, prop: m.prop, headline: m.headline, cycle: m.cycle, assets };
}

/** Sends the run to the page's table. Returns a one-line status for the log. */
export async function publishReport(report: Report, env: Env, settingsNote: string, f: Fetch = fetch): Promise<string> {
  const t = feedTarget(env);
  if (!t) return "skipped (SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY not set)";
  try {
    const r = await f(`${t.url}/rest/v1/perp_radar_runs`, {
      method: "POST",
      headers: { ...headers(t), prefer: "return=minimal" },
      body: JSON.stringify(feedRow(report, settingsNote)),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (r.ok) return "sent";
    const body = scrubKey((await r.text().catch(() => "")).slice(0, 200), t);
    return `failed (${r.status}${body ? `: ${body}` : ""})`;
  } catch (err) {
    return `failed (${scrubKey(err instanceof Error ? err.message : String(err), t)})`;
  }
}
