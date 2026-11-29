// The Trading Desk feed: each run's ideas and the executor's plan for every one of them go where the Trading Desk reads
// them ("Today" screen), and the executor's settings can come from the desk instead of repo variables.
//   Upstash Redis (the journal web app's store): KV_REST_API_URL (repo variable) + KV_REST_API_TOKEN (secret).
//   Supabase (the claude.ai page): SUPABASE_URL (repo variable) + SUPABASE_SERVICE_ROLE_KEY (secret).
// Either, both or neither; each is off unless both of its settings are set.
//
// The executor's settings are read through the store the desk saves them to ("desk:settings" in its Kv: Redis on any
// host, or files), not through the feed's Upstash target, so a store the feed does not publish to still pauses the
// executor. The Supabase page's row is read as well when that store is not Redis.
//
// The page retunes the executor inside fixed ranges, in either direction: it can loosen as well as tighten. Over the
// defaults it can raise leverage from 3x to 10x, risk per trade from 0.5% to 1% and entries a day from 2 to 3 (NUMERIC
// below; the same ranges the env variables are clamped to). What it cannot do: it never sees or sets PROPR_LIVE,
// PROPR_API_KEY or PROPR_ACCOUNT_ID, and its "paused" switch can only turn the kill switch on.
// Its trade mode (src/exec/approvals.ts) is set here and only here: "auto" is saved bound to the account the server
// trades, and anything else, or a mode from the server's env or the Supabase page, is approval.
//
// Saved settings that cannot be read stop the executor for that run (executorSettings): running on the env's defaults
// would drop the pause switch and every value the desk had tightened.
import type { Fetch } from "./http.ts";
import type { Kv } from "./journal/store.ts";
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

/** What the desk saves: known fields only, clamped to the same ranges, booleans kept as booleans. `accountId`: the
 * account the server trades (PROPR_ACCOUNT_ID); "auto" is saved bound to it, and without one it is not saved. */
export function cleanDeskSettings(raw: unknown, accountId?: string): Record<string, number | string | boolean> {
  const out: Record<string, number | string | boolean> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const s = raw as Record<string, unknown>;
  for (const k of NUMERIC) {
    const v = s[k.field];
    if (v == null || v === "") continue;
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.replace(",", ".")) : NaN;
    if (Number.isFinite(n)) out[k.field] = Math.min(k.hi, Math.max(k.lo, k.int ? Math.floor(n) : n));
  }
  if (s.ladderLeverageMode === "total" || s.ladderLeverageMode === "per_rung") out.ladderLeverageMode = s.ladderLeverageMode;
  if (typeof s.firstAtMarket === "boolean") out.firstAtMarket = s.firstAtMarket;
  if (typeof s.paused === "boolean") out.paused = s.paused;
  const acct = accountId?.trim();
  if (s.tradeMode === "auto" && acct) {
    out.tradeMode = "auto";
    out.tradeModeAccount = acct;
  } else if (s.tradeMode === "auto" || s.tradeMode === "approval") out.tradeMode = "approval";
  return out;
}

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
  if (s.tradeMode === "auto" && typeof s.tradeModeAccount === "string" && s.tradeModeAccount.trim()) {
    out.PROPR_TRADE_MODE = "auto";
    out.PROPR_TRADE_MODE_ACCOUNT = s.tradeModeAccount.trim();
  }
  return out;
}

const MODE_KEYS = ["PROPR_TRADE_MODE", "PROPR_TRADE_MODE_ACCOUNT"];

/** Repo env with the page's settings on top (they win, whether tighter or looser than the env's). The page can only
 * turn the kill switch on, never off, and never touches the live flag, key or account. */
export function mergeSettings(env: Env, page: Record<string, string>): Env {
  const merged: Env = { ...env, ...page };
  if (env.PROPR_KILL?.trim()) merged.PROPR_KILL = env.PROPR_KILL;
  if (page.PROPR_KILL === "true") merged.PROPR_KILL = "true";
  for (const k of ["PROPR_LIVE", "PROPR_API_KEY", "PROPR_ACCOUNT_ID", "PROPR_API_URL"]) merged[k] = env[k];
  // The trade mode comes from the desk's saved settings only, never the server's env: nothing saved is approval.
  for (const k of MODE_KEYS) merged[k] = page[k];
  return merged;
}

/** `readable` is false when settings are kept somewhere (Redis or Supabase is set) but the read failed: what is saved
 * there, the pause switch included, is unknown. No feed, no saved row and an empty row are all readable. */
export type PageSettings = { env: Record<string, string>; updatedAt: string | null; note: string; readable: boolean };

const unreadable = (why: string): PageSettings => ({ env: {}, updatedAt: null, note: `settings unreadable (${why})`, readable: false });

/** The key the desk saves its settings under, in its own store (src/journal/app.ts, PUT /api/desk/settings). */
export const DESK_SETTINGS_KEY = "desk:settings";
type DeskStore = Pick<Kv, "get" | "kind">;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The desk's saved settings, read from the store the desk writes them to. Nothing saved is readable (the repo's
 * variables apply). A store that throws, or a saved doc that is not the object the desk writes, is unreadable: what
 * was saved, the pause included, is then unknown, and it is not taken for "nothing saved". */
export async function fetchDeskSettings(kv: DeskStore, secrets: Array<string | undefined> = []): Promise<PageSettings> {
  try {
    const doc = await kv.get(DESK_SETTINGS_KEY);
    if (doc == null) return { env: {}, updatedAt: null, note: "repo variables (no settings saved on the desk)", readable: true };
    if (!isObject(doc) || !isObject(doc.settings)) return unreadable("the saved desk settings are malformed");
    const e = settingsToEnv(doc.settings);
    const at = typeof doc.updatedAt === "string" ? doc.updatedAt : null;
    return { env: e, updatedAt: at, note: Object.keys(e).length ? `desk settings (saved ${at ?? "?"})` : "repo variables (desk settings empty)", readable: true };
  } catch (err) {
    // The store's own error text, with the store's token taken out should it ever carry it.
    let why = err instanceof Error ? err.message : String(err);
    for (const x of secrets) if (x?.trim()) why = why.split(x.trim()).join("***");
    return unreadable(why);
  }
}

/** The env the executor runs on: the repo's with the saved settings on top. `env` is null when the saved settings could
 * not be read; the caller must then not run the executor at all (fail closed), and `note` says why.
 * `kv` is the desk's own store (the scan job's, or kvFromEnv for the CLI), the same one the agent path reads
 * (src/core/propr.ts, withDesk). When it is not Redis and the Supabase page is set, that page's row is read too: its
 * values sit under the desk's, and a pause on either one pauses. */
export async function executorSettings(env: Env, kv: DeskStore, f: Fetch = fetch): Promise<{ env: Env | null; note: string }> {
  let page = await fetchDeskSettings(kv, [env.KV_REST_API_TOKEN, env.UPSTASH_REDIS_REST_TOKEN]);
  if (page.readable && kv.kind !== "redis" && feedTarget(env)) {
    const sb = await fetchPageSettings({ SUPABASE_URL: env.SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: env.SUPABASE_SERVICE_ROLE_KEY }, f);
    // The Supabase page cannot switch the desk to automatic: only the desk's owner session can.
    for (const k of MODE_KEYS) delete sb.env[k];
    if (!sb.readable) page = sb;
    else if (Object.keys(sb.env).length) {
      const kill = sb.env.PROPR_KILL === "true" || page.env.PROPR_KILL === "true";
      page = { ...page, env: { ...sb.env, ...page.env, ...(kill ? { PROPR_KILL: "true" } : {}) }, note: Object.keys(page.env).length ? `${page.note}, over ${sb.note}` : sb.note };
    }
  }
  return { env: page.readable ? mergeSettings(env, page.env) : null, note: page.note };
}

/** Reads the page's settings row. `readable: false` on any failure, with the reason in `note`. */
export async function fetchPageSettings(env: Env, f: Fetch = fetch): Promise<PageSettings> {
  const rt = redisTarget(env);
  if (rt) return fetchRedisSettings(rt, f);
  const t = feedTarget(env);
  if (!t) return { env: {}, updatedAt: null, note: "repo variables (feed off)", readable: true };
  try {
    const r = await f(`${t.url}/rest/v1/perp_radar_settings?id=eq.1&select=settings,updated_at`, {
      headers: headers(t),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) return unreadable(String(r.status));
    const rows = (await r.json()) as Array<{ settings?: unknown; updated_at?: string }>;
    if (!Array.isArray(rows)) return unreadable("unexpected reply");
    const row = rows[0];
    if (!row) return { env: {}, updatedAt: null, note: "repo variables (no settings saved on the page)", readable: true };
    const e = settingsToEnv(row.settings);
    return { env: e, updatedAt: row.updated_at ?? null, note: Object.keys(e).length ? `page settings (saved ${row.updated_at ?? "?"})` : "repo variables (page settings empty)", readable: true };
  } catch (err) {
    return unreadable(scrubKey(err instanceof Error ? err.message : String(err), t));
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

/** Sends the run to every target that's set. Returns a one-line status for the log. */
export async function publishReport(report: Report, env: Env, settingsNote: string, f: Fetch = fetch): Promise<string> {
  const rt = redisTarget(env);
  const sb = feedTarget(env);
  if (!rt && !sb) return "skipped (neither KV_REST_API_URL + KV_REST_API_TOKEN nor SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY set)";
  const out: string[] = [];
  if (rt) out.push(`redis ${await publishRedis(report, rt, settingsNote, f)}`);
  if (sb) out.push(`supabase ${await publishSupabase(report, sb, settingsNote, f)}`);
  return out.length === 1 && !rt ? out[0]!.replace(/^supabase /, "") : out.join(", ");
}

async function publishSupabase(report: Report, t: FeedTarget, settingsNote: string, f: Fetch): Promise<string> {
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

// ---------- Upstash Redis (the journal web app) ----------

/** Keys the web app reads; the app's store adds the same "perp-radar:" prefix. */
export const REDIS_KEYS = { runs: "perp-radar:feed:runs", settings: "perp-radar:desk:settings" } as const;
/** Runs kept: eight a day for a week. */
export const REDIS_RUNS_KEPT = 56;

/** Only https Upstash hosts, so the token can't be sent anywhere else by a typo in the variable. */
export function redisTarget(env: Env): FeedTarget | null {
  const raw = env.KV_REST_API_URL?.trim() || env.UPSTASH_REDIS_REST_URL?.trim();
  const key = env.KV_REST_API_TOKEN?.trim() || env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!raw || !key) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || !/^[a-z0-9-]+\.upstash\.io$/i.test(u.hostname)) return null;
  return { url: `https://${u.hostname}`, key };
}

async function redisCall(t: FeedTarget, path: string, body: unknown, f: Fetch): Promise<unknown> {
  const r = await f(`${t.url}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${t.key}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const text = await r.text().catch(() => "");
  if (!r.ok) throw new Error(`${r.status}${text ? `: ${text.slice(0, 200)}` : ""}`);
  return text ? JSON.parse(text) : null;
}

async function publishRedis(report: Report, t: FeedTarget, settingsNote: string, f: Fetch): Promise<string> {
  try {
    const row = JSON.stringify(feedRow(report, settingsNote));
    const res = (await redisCall(t, "/pipeline", [["LPUSH", REDIS_KEYS.runs, row], ["LTRIM", REDIS_KEYS.runs, "0", String(REDIS_RUNS_KEPT - 1)]], f)) as Array<{ error?: string }> | null;
    const err = res?.find((x) => x?.error)?.error;
    return err ? `failed (${scrubKey(err, t)})` : "sent";
  } catch (err) {
    return `failed (${scrubKey(err instanceof Error ? err.message : String(err), t)})`;
  }
}

async function fetchRedisSettings(t: FeedTarget, f: Fetch): Promise<PageSettings> {
  try {
    const res = (await redisCall(t, "", ["GET", REDIS_KEYS.settings], f)) as { result?: string | null } | null;
    if (!res || typeof res !== "object" || !("result" in res)) return unreadable("unexpected reply");
    if (res.result == null) return { env: {}, updatedAt: null, note: "repo variables (no settings saved on the desk)", readable: true };
    const doc = JSON.parse(res.result) as { settings?: unknown; updatedAt?: string };
    const e = settingsToEnv(doc.settings);
    return { env: e, updatedAt: doc.updatedAt ?? null, note: Object.keys(e).length ? `desk settings (saved ${doc.updatedAt ?? "?"})` : "repo variables (desk settings empty)", readable: true };
  } catch (err) {
    return unreadable(scrubKey(err instanceof Error ? err.message : String(err), t));
  }
}
