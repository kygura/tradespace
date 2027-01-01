import { z } from "zod";
import { STABLES_URL, parseBgSeries, parseStablecoins } from "./cycle/sources.ts";
import { pool } from "./http.ts";

// The keyless macro block (ported from hypertrade's radar/macro.ts): Fed policy and funding rates, the Treasury curve,
// Fed net liquidity, the dollar, credit and vol stress, stablecoin supply, other central banks, the last CPI and NFP
// prints, the macro calendar and the market's odds for the next FOMC. Sources: FRED fredgraph CSV (one series per
// request), the Treasury's Daily Treasury Statement, Yahoo's chart API, Polymarket's gamma API, DefiLlama.
// Every change and z-score runs over the series' own history, so nothing is stored. A failed source is a gap line,
// never a crash. No response text reaches the output: only numbers, dates and labels built here.
// `bun run macro` prints it; GET /api/v1/macro (src/agent/tools.ts) serves it from a 30-minute in-process cache.

export const MACRO = {
  /** History fetched for daily and weekly FRED series (z over a year, 13w changes). */
  fredDays: 400,
  /** Monthly series: the prior month's YoY needs 14 months. */
  monthlyDays: 480,
  timeoutMs: 8_000,
  concurrency: 8,
  calendarDays: 14,
  /** The in-process cache of the full block, so a routine that asks twice does not refetch. */
  cacheMs: 30 * 60_000,
  /** Days since a series' last observation past which it prints STALE; a FRED_MACRO entry can set its own. */
  staleDays: { daily: 5, weekly: 12, monthly: 70 },
  /** Risk-off tells (docs/CONSOLIDATION.md, macro bar). Change only in a commit, with the scorecard as evidence. */
  tells: { netLiq4wB: 0, hyWiden4wBp: 25, volZ: 2, dxy4wPct: 2, fomcMoveProb: 0.6 },
  /**
   * The macro gate (docs/five-year-plan.md, section 4): seven conditions and two crypto confirmations that time the
   * build-up and the dry-powder deployment. It never decides whether the prop accounts trade now. Thresholds are the
   * plan's proposals; change them only in a commit.
   */
  gate: {
    /** 1 Fed path: next FOMC hike odds under this, and the 2Y yield under the funds floor (cuts priced). */
    fedHikeMax: 0.2,
    fed2yUnderFloorBp: 0,
    /** 2 Real rates: 10Y TIPS under its 26-week average and this far under its 1-year peak. */
    realAvgDays: 182,
    realUnderPeakBp: 40,
    /** 3 Net liquidity: 13-week change above this ($B), Fed bill holdings rising over 13 weeks, standing repo under this ($B). */
    netLiq13wB: 100,
    standingRepoMaxB: 1,
    /** 4 Dollar: DXY under its 200-day average and this far under its 1-year high. */
    dxyUnderHighPct: 3,
    /** 5 Global liquidity: Fed + ECB + BoJ balance sheets in dollars, 13-week change above this (%). */
    global13wPct: 0,
    /** 6 Credit: HY OAS this far under its 1-year peak and lower than 4 weeks ago. */
    hyUnderPeakBp: 50,
    /** 7 Equity risk appetite: Nasdaq 100 over its 200-day average with VIX under this. */
    vixMax: 20,
    /** 200-day averages count trading closes. */
    avgCloses: 200,
    /** Confirmations: BTC ETF net flows over 4 weeks above this, stablecoin supply 30-day change above this (%). */
    etf4w: 0,
    stables30dPct: 0,
    /** Phases: ramp from `rampAt` open; deploy at `deployAt` open for `deployWeeks` straight weekly reads plus both confirmations. */
    rampAt: 3,
    deployAt: 5,
    deployWeeks: 4,
    /** Weekly reads scored back from today, for the deploy streak and the late-season check. */
    weeks: 12,
  },
  /** bitcoin-data.com's keyless quota is 15 calls a day, shared with the cycle model: ETF flows are fetched twice a day at most. */
  etfCacheMs: 12 * 60 * 60_000,
} as const;

type Cadence = keyof typeof MACRO.staleDays;

/**
 * FRED series by id, with their cadence and the unit FRED publishes them in. A monthly point is dated the 1st of
 * its month, so a series released late in the month after next sets `staleDays` past its normal age.
 */
export const FRED_MACRO = {
  DFEDTARU: { cadence: "daily", unit: "%" }, // Fed funds target range, upper
  DFEDTARL: { cadence: "daily", unit: "%" }, // lower
  EFFR: { cadence: "daily", unit: "%" },
  IORB: { cadence: "daily", unit: "%" },
  SOFR: { cadence: "daily", unit: "%" },
  DGS2: { cadence: "daily", unit: "%" },
  DGS10: { cadence: "daily", unit: "%" },
  DFII10: { cadence: "daily", unit: "%" }, // 10Y TIPS (real) yield
  T10Y2Y: { cadence: "daily", unit: "pp" },
  WALCL: { cadence: "weekly", unit: "$M" }, // Fed total assets, Wednesday level
  WDTGAL: { cadence: "weekly", unit: "$M" }, // TGA, Wednesday level
  RRPONTSYD: { cadence: "daily", unit: "$B" }, // overnight reverse repo
  WRBWFRBL: { cadence: "weekly", unit: "$M" }, // reserve balances, Wednesday level (WRESBAL is the week average)
  WSHOBL: { cadence: "weekly", unit: "$M" }, // Fed holdings of Treasury bills, Wednesday level (reserve-management buying)
  RPONTSYD: { cadence: "daily", unit: "$B" }, // standing repo: Treasury repo the Fed bought overnight
  BAMLH0A0HYM2: { cadence: "daily", unit: "%" }, // ICE BofA US high yield OAS
  ECBASSETSW: { cadence: "weekly", unit: "€M" },
  JPNASSETS: { cadence: "monthly", unit: "¥100M", staleDays: 80 }, // out ~5 weeks after its date: up to ~70 days old
  M2SL: { cadence: "monthly", unit: "$B", staleDays: 95 }, // H.6, fourth Tuesday of the next month: up to ~89 days old
  CPIAUCSL: { cadence: "monthly", unit: "index", staleDays: 80 }, // up to ~75 days old on release day
  CPILFESL: { cadence: "monthly", unit: "index", staleDays: 80 },
  PAYEMS: { cadence: "monthly", unit: "thousands" },
  UNRATE: { cadence: "monthly", unit: "%" },
} as const satisfies Record<string, { cadence: Cadence; unit: string; staleDays?: number }>;
export type FredMacroId = keyof typeof FRED_MACRO;

const YAHOO_MACRO = ["^TNX", "DX-Y.NYB", "^VIX", "^MOVE", "^NDX", "EURUSD=X", "JPY=X"] as const;
type YahooMacroSymbol = (typeof YAHOO_MACRO)[number];
/** Two years where the gate needs a 200-day average a few months back. */
const YAHOO_RANGE: Partial<Record<YahooMacroSymbol, string>> = { "DX-Y.NYB": "2y", "^NDX": "2y" };
const ETF_URL = "https://bitcoin-data.com/v1/etf-flow-btc";

const TGA_CLOSING = "Treasury General Account (TGA) Closing Balance";
const DTS_TGA_URL = `https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v1/accounting/dts/operating_cash_balance?sort=-record_date&page%5Bsize%5D=10&fields=record_date,account_type,open_today_bal&filter=account_type:eq:${encodeURIComponent(TGA_CLOSING)}`;
/** Open fed-rates events ending on or after the FOMC, soonest first: without the floor, year-end events crowd it out. */
const polymarketFedUrl = (fomcDate: string) =>
  `https://gamma-api.polymarket.com/events/keyset?limit=20&closed=false&tag_slug=fed-rates&order=endDate&ascending=true&end_date_min=${fomcDate}`;

export interface Point {
  date: string;
  value: number;
}

export interface MacroGap {
  source: string;
  reason: string;
}

// ─── calendar ───

// The release dates and times live in src/macro-dates.ts (no packages: the watch image reads them for its event windows).
export { MACRO_DATES, RELEASE_ET, easternToUtc, type MacroKind } from "./macro-dates.ts";
import { MACRO_DATES, RELEASE_ET, easternToUtc, type MacroKind } from "./macro-dates.ts";

/** Population z of `x` against `base`; null when the base is under 24 points or flat. */
export function zScore(x: number, base: number[]): number | null {
  if (base.length < 24) return null;
  const mean = base.reduce((a, v) => a + v, 0) / base.length;
  const sd = Math.sqrt(base.reduce((a, v) => a + (v - mean) ** 2, 0) / base.length);
  return Number.isFinite(sd) && sd > 0 ? (x - mean) / sd : null;
}

const DAY = 86_400_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const msOf = (date: string) => Date.parse(`${date}T00:00:00Z`);
const addDays = (date: string, n: number) => day(msOf(date) + n * DAY);
const addMonths = (date: string, n: number) => {
  const d = new Date(`${date.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return day(d.getTime());
};
const finite = (x: unknown): number | null => {
  const n = typeof x === "string" ? Number(x) : x;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

// ─── transport (fetchFred is also used by intel/collect.ts) ───

export class FetchError extends Error {
  constructor(
    readonly status: number | string,
    message: string,
  ) {
    super(message);
  }
}

export const errStatus = (e: unknown): number | string => (e instanceof FetchError ? e.status : e instanceof Error && e.name === "TimeoutError" ? "timeout" : "error");
/**
 * A gap's detail is a short reason we wrote, never response text: it reaches the prompt, so an upstream body
 * (or a zod message quoting a received value) must not. Transport errors keep the runtime's own message.
 */
export const errDetail = (e: unknown): string => {
  if (e instanceof FetchError) return e.message;
  if (e instanceof z.ZodError) return `unexpected response shape at ${[...new Set(e.issues.map((i) => i.path.join(".") || "(root)"))].slice(0, 5).join(", ")}`;
  if (e instanceof Error && e.name === "TimeoutError") return "timed out";
  return (e instanceof Error ? e.message : String(e)).replace(/[^\w .:/()-]/g, "").slice(0, 120);
};

async function fetchText(f: typeof fetch, url: string, init: RequestInit = {}, timeoutMs: number = MACRO.timeoutMs): Promise<string> {
  const res = await f(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (!res.ok) throw new FetchError(res.status, `HTTP ${res.status}`);
  return text;
}
export async function fetchJson(f: typeof fetch, url: string, init: RequestInit = {}, timeoutMs: number = MACRO.timeoutMs): Promise<unknown> {
  const text = await fetchText(f, url, init, timeoutMs);
  try {
    return JSON.parse(text);
  } catch {
    throw new FetchError("bad-json", "response is not JSON");
  }
}

// ─── parsers ───

/** FRED fredgraph CSV → points. FRED marks a day without a print with "" (or "." in older files); both are skipped. */
export function parseFredCsv(csv: string, id?: string): Point[] {
  const [header = "", ...rows] = csv.trim().split(/\r?\n/);
  const [dateCol, idCol, ...rest] = header.split(",");
  if (dateCol !== "observation_date" || !idCol || rest.length || (id !== undefined && idCol !== id)) throw new FetchError("bad-csv", "not a FRED CSV for the series");
  const out: Point[] = [];
  for (const line of rows) {
    const [date, raw = ""] = line.split(",");
    const value = raw.trim() === "" || raw.trim() === "." ? null : finite(raw);
    if (date && ISO_DATE.test(date) && value !== null) out.push({ date, value });
  }
  return out;
}

export const FRED_ID = /^[A-Z0-9_]{1,40}$/;
const fredgraphUrl = (id: string, cosd: string) => `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}&cosd=${cosd}`;

/**
 * MACRO_FRED_FEED_URL: read FRED through api/fredfeed.ts (a Vercel Function in Frankfurt) instead of fredgraph. FRED's
 * Akamai edge answers Ample's address with 403 on and off (Dec 2026: the same request flips between 200 and 403 a
 * minute apart, worse on bursts), so the desk reads the function, which the edge caches for an hour.
 */
export const fredFeedUrl = (env: Record<string, string | undefined> = process.env): string | null => env.MACRO_FRED_FEED_URL?.trim() || null;

/**
 * One series per request (several ids return a ZIP). No user-agent header: fredgraph stalls custom ones. With
 * `feed` (default MACRO_FRED_FEED_URL) the same CSV comes from the feed function; without it, from fredgraph.
 */
export async function fetchFred(
  f: typeof fetch,
  id: string,
  now: Date,
  days: number,
  timeoutMs: number = MACRO.timeoutMs,
  feed: string | null = fredFeedUrl(),
): Promise<Point[]> {
  const cosd = day(now.getTime() - days * DAY);
  if (feed) {
    const url = `${feed}${feed.includes("?") ? "&" : "?"}id=${encodeURIComponent(id)}&cosd=${cosd}`;
    try {
      // The function retries FRED itself (up to ~30s); one try here, inside a timeout that covers its retries.
      const points = parseFredCsv(await fetchText(f, url, {}, Math.max(timeoutMs, FRED_FEED_TIMEOUT_MS)), id);
      if (!points.length) throw new FetchError("empty", "no observations in the window");
      fredLastGood.set(id, { points, at: now.getTime() });
      return points;
    } catch (e) {
      // FRED's edge refuses on and off: the last good copy (its dates show its age; the block marks it STALE when old).
      const last = fredLastGood.get(id);
      if (last && now.getTime() - last.at <= FRED_LAST_GOOD_MS) return last.points;
      throw e;
    }
  }
  return fetchFredDirect(f, id, cosd, timeoutMs);
}

const FRED_FEED_TIMEOUT_MS = 35_000;
const FRED_LAST_GOOD_MS = 24 * 3_600_000;
/** The last series the feed returned, per id, in this process. Exported for tests. */
export const fredLastGood = new Map<string, { points: Point[]; at: number }>();

const FredApiResponse = z.object({ observations: z.array(z.object({ date: z.string(), value: z.string() })) });

/**
 * FRED's official API (a free key, FRED_API_KEY): what the feed function uses when it has one. "." marks a day
 * without a print. The key is in the URL, so errors carry only our own text.
 */
export async function fetchFredApi(f: typeof fetch, id: string, cosd: string, key: string, timeoutMs: number = MACRO.timeoutMs): Promise<Point[]> {
  const url = `https://api.stlouisfed.org/fred/series/observations?series_id=${encodeURIComponent(id)}&observation_start=${cosd}&file_type=json&api_key=${encodeURIComponent(key)}`;
  const raw = FredApiResponse.parse(await fetchJson(f, url, {}, timeoutMs));
  const out: Point[] = [];
  for (const o of raw.observations) {
    const value = o.value.trim() === "." || o.value.trim() === "" ? null : finite(o.value);
    if (ISO_DATE.test(o.date) && value !== null) out.push({ date: o.date, value });
  }
  if (!out.length) throw new FetchError("empty", "no observations in the window");
  return out;
}

/** fredgraph itself: what the feed function calls. */
export async function fetchFredDirect(f: typeof fetch, id: string, cosd: string, timeoutMs: number = MACRO.timeoutMs): Promise<Point[]> {
  const url = fredgraphUrl(id, cosd);
  let csv: string;
  try {
    csv = await fetchText(f, url, {}, timeoutMs);
  } catch (e) {
    // An HTTP answer or a stall: no retry (a stalled series would cost the timeout twice).
    if (e instanceof FetchError || (e instanceof Error && e.name === "TimeoutError")) throw e;
    // Transport error (FRED's HTTP/2 edge resets streams): one retry on a fresh, non-reused connection.
    csv = await fetchText(f, url, { headers: { connection: "close" } }, timeoutMs);
  }
  const points = parseFredCsv(csv, id);
  if (!points.length) throw new FetchError("empty", "no observations in the window");
  return points;
}

/** Points back to fredgraph's CSV, for the feed function (parseFredCsv reads it on the other side). */
export const fredCsv = (id: string, points: Point[]): string => [`observation_date,${id}`, ...points.map((p) => `${p.date},${p.value}`)].join("\n") + "\n";

const YahooChart = z.object({
  chart: z.object({
    result: z
      .array(
        z.object({
          meta: z.object({ regularMarketPrice: z.number().nullable().optional(), regularMarketTime: z.number().nullable().optional() }).passthrough(),
          timestamp: z.array(z.number()).optional(),
          indicators: z.object({ quote: z.array(z.object({ close: z.array(z.number().nullable()).optional() }).passthrough()) }),
        }),
      )
      .min(1),
  }),
});

export interface YahooQuote {
  price: number | null;
  /** ISO time of `price`. */
  time: string | null;
  /** Daily closes by UTC date; the last bar is the session in progress. */
  closes: Point[];
}

/** Yahoo v8 chart. It answers 429 without a browser user-agent. */
export async function fetchYahoo(f: typeof fetch, sym: string, range: string, timeoutMs: number = MACRO.timeoutMs): Promise<YahooQuote> {
  const raw = await fetchJson(f, `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=1d`, { headers: { "user-agent": "Mozilla/5.0" } }, timeoutMs);
  const res = YahooChart.parse(raw).chart.result[0]!;
  const ts = res.timestamp ?? [];
  const closes = res.indicators.quote[0]?.close ?? [];
  const points: Point[] = [];
  ts.forEach((t, i) => {
    const c = closes[i];
    if (typeof c === "number" && Number.isFinite(c)) points.push({ date: day(t * 1000), value: c });
  });
  const time = finite(res.meta.regularMarketTime);
  return { price: finite(res.meta.regularMarketPrice), time: time === null ? null : new Date(time * 1000).toISOString(), closes: points };
}

const DtsResponse = z.object({ data: z.array(z.object({ record_date: z.string().regex(ISO_DATE), account_type: z.string(), open_today_bal: z.string() })) });

/** Daily Treasury Statement → TGA closing balance in $M, ascending. The closing row carries it in open_today_bal. */
export function parseDtsTga(json: unknown): Point[] {
  return DtsResponse.parse(json)
    .data.flatMap((r) => {
      const value = r.account_type === TGA_CLOSING && r.open_today_bal.trim() ? finite(r.open_today_bal) : null;
      return value === null ? [] : [{ date: r.record_date, value }];
    })
    .sort((a, b) => (a.date < b.date ? -1 : 1));
}

type OddsLabel = "hold" | "+25bp" | "+50bp" | "-25bp" | "-50bp";
const ODDS_LABELS: Array<[RegExp, OddsLabel]> = [
  [/^no change$/i, "hold"],
  [/^25 ?bps? increase$/i, "+25bp"],
  [/^50\+? ?bps? increase$/i, "+50bp"],
  [/^25 ?bps? decrease$/i, "-25bp"],
  [/^50\+? ?bps? decrease$/i, "-50bp"],
];

export interface FedOdds {
  volumeUsd: number | null;
  /** Yes price per outcome, highest first. */
  outcomes: Array<{ label: OddsLabel; p: number }>;
  hike: number;
  cut: number;
}

/** Polymarket encodes outcomes and their prices as JSON strings inside the JSON. */
const jsonString = z.string().transform((s, ctx) => {
  try {
    return JSON.parse(s) as unknown;
  } catch {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "not JSON" });
    return z.NEVER;
  }
});
const probability = z.string().regex(/^\d+(\.\d+)?$/).transform(Number).pipe(z.number().max(1));
const OddsMarket = z.object({
  groupItemTitle: z.string().optional(),
  outcomes: jsonString.pipe(z.tuple([z.literal("Yes"), z.literal("No")])).optional(),
  outcomePrices: jsonString.pipe(z.tuple([probability, probability])),
  closed: z.boolean().optional(),
});
const PolyEvents = z.object({ events: z.array(z.object({ title: z.string(), endDate: z.string().optional(), volume: z.union([z.number(), z.string()]).optional(), markets: z.array(z.unknown()).optional() })) });

/**
 * The "Fed Decision in <Month>?" event for the FOMC on `fomcDate` (combo and yearly markets are other events),
 * ending on or after that day. Outcome labels come from a fixed set; an unrecognised outcome is dropped. Null
 * when no such event is open.
 */
export function parseFedOdds(json: unknown, fomcDate: string): FedOdds | null {
  const title = new RegExp(`^Fed Decision in ${MONTHS[Number(fomcDate.slice(5, 7)) - 1]}\\?$`, "i");
  const event = PolyEvents.parse(json)
    .events.filter((e) => title.test(e.title) && e.endDate !== undefined && e.endDate.slice(0, 10) >= fomcDate)
    .sort((a, b) => (a.endDate! < b.endDate! ? -1 : 1))[0];
  if (!event) return null;
  const outcomes = z
    .array(OddsMarket)
    .parse(event.markets ?? [])
    .flatMap((mk) => {
      const label = ODDS_LABELS.find(([re]) => re.test(mk.groupItemTitle ?? ""))?.[1];
      return label && !mk.closed ? [{ label, p: mk.outcomePrices[0] }] : [];
    })
    .sort((a, b) => b.p - a.p);
  if (!outcomes.length) return null;
  const sum = (sign: string) => outcomes.filter((o) => o.label.startsWith(sign)).reduce((s, o) => s + o.p, 0);
  return { volumeUsd: finite(event.volume), outcomes, hike: sum("+"), cut: sum("-") };
}

// ─── derivations (pure) ───

/** The last point on or before `date` (series ascending). */
function valueAt(series: Point[], date: string): Point | null {
  let out: Point | null = null;
  for (const p of series) {
    if (p.date > date) break;
    out = p;
  }
  return out;
}

const baseOf = (series: Point[], days: number) => {
  const last = series.at(-1);
  return last ? valueAt(series, addDays(last.date, -days)) : null;
};
/** Last value minus the value `days` before the series' own last date (on or before); null without that history. */
function change(series: Point[], days: number): number | null {
  const base = baseOf(series, days);
  return base ? series.at(-1)!.value - base.value : null;
}
function pctChange(series: Point[], days: number): number | null {
  const base = baseOf(series, days);
  return base && base.value ? (series.at(-1)!.value / base.value - 1) * 100 : null;
}

const atMonth = (series: Point[], date: string) => series.find((p) => p.date === date) ?? null;
/** Percent change over `months` between exact monthly observations ending at `date`; null when either month is missing. */
export function monthChange(series: Point[], months: number, date = series.at(-1)?.date): number | null {
  const now = date ? atMonth(series, date) : null;
  const then = date ? atMonth(series, addMonths(date, -months)) : null;
  return now && then && then.value ? (now.value / then.value - 1) * 100 : null;
}
/** v[t] / v[t - 12 months] - 1, in percent; a missing base month is null, never the nearest one. */
export const yoy = (series: Point[], date?: string) => monthChange(series, 12, date);

/** The latest change in a step series (the Fed's target): its first day and size in bp. */
export function lastMove(series: Point[]): { date: string; bp: number } | null {
  for (let i = series.length - 1; i > 0; i--) {
    const d = series[i]!.value - series[i - 1]!.value;
    if (Math.abs(d) > 1e-9) return { date: series[i]!.date, bp: Math.round(d * 100) };
  }
  return null;
}

/**
 * Fed net liquidity in $B. Units: WALCL and the TGA are
 * millions of dollars, RRPONTSYD is billions; normalise to billions before combining.
 */
export const netLiquidityB = (walclM: number, tgaM: number, rrpB: number) => walclM / 1000 - tgaM / 1000 - rrpB;

/** Net liquidity on each WALCL Wednesday: the TGA of that same Wednesday and the RRP print on or before it. */
export function netLiquidity(walcl: Point[], tga: Point[], rrp: Point[]): Point[] {
  return walcl.flatMap((w) => {
    const t = tga.find((p) => p.date === w.date);
    const r = valueAt(rrp, w.date);
    return t && r ? [{ date: w.date, value: netLiquidityB(w.value, t.value, r.value) }] : [];
  });
}

/** z of `x` against the series' points in the year before `date`. */
const z1y = (series: Point[], x: number, date: string) =>
  zScore(
    x,
    series.filter((p) => p.date < date && p.date >= addDays(date, -365)).map((p) => p.value),
  );

/** A Yahoo quote as a series ending in the live price, so changes and z run against it. */
function live(q: YahooQuote | undefined) {
  if (!q) return null;
  const close = q.closes.at(-1);
  const price = q.price ?? close?.value ?? null;
  const date = q.price !== null && q.time ? q.time.slice(0, 10) : close?.date;
  if (price === null || !date) return null;
  const series = [...q.closes.filter((p) => p.date < date), { date, value: price }];
  return { price, date, time: q.price !== null && q.time ? q.time.slice(11, 16) : null, series, z: z1y(series, price, date) };
}

// ─── collection ───

export interface MacroData {
  fred: Partial<Record<FredMacroId, Point[]>>;
  yahoo: Partial<Record<YahooMacroSymbol, YahooQuote>>;
  /** Daily Treasury Statement TGA, $M. */
  tga: Point[] | null;
  /** Polymarket's odds for the next FOMC. */
  odds: FedOdds | null;
  /** Total USD-pegged stablecoin supply, USD; the last day is partial. */
  stables: Point[] | null;
  /** US spot BTC ETF net flows per day (bitcoin-data.com, in BTC); the last week is marked delayed there. */
  etf: Point[] | null;
  gaps: MacroGap[];
}

let etfCache: { at: number; points: Point[] } | null = null;

/** FOMC, CPI and NFP releases from the start of today (UTC), so a print earlier today still shows. */
function macroCalendar(now: Date): Array<{ kind: MacroKind; date: string; at: string }> {
  const from = Date.parse(`${day(now.getTime())}T00:00:00Z`);
  return (Object.keys(MACRO_DATES) as MacroKind[])
    .flatMap((kind) => MACRO_DATES[kind].map((date) => ({ kind, date, at: easternToUtc(date, ...RELEASE_ET[kind]) })))
    .filter((e) => Date.parse(e.at) >= from)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** The next FOMC decision after `now`; one decided earlier today is past, and its odds are settled. */
const nextFomc = (now: Date) => macroCalendar(now).find((e) => e.kind === "fomc" && Date.parse(e.at) > now.getTime());

const nonEmpty = <T,>(xs: T[], why: string): T[] => {
  if (!xs.length) throw new FetchError("empty", why);
  return xs;
};

/** About 28 keyless requests, `MACRO.concurrency` at a time. Never throws: a failed source becomes a gap. */
export async function collectMacro(f: typeof fetch, now: Date): Promise<MacroData> {
  const m: MacroData = { fred: {}, yahoo: {}, tga: null, odds: null, stables: null, etf: null, gaps: [] };
  const fomc = nextFomc(now);
  const jobs: Array<[string, () => Promise<void>]> = [
    ...(Object.keys(FRED_MACRO) as FredMacroId[]).map((id): [string, () => Promise<void>] => [
      `fred.${id}`,
      async () => {
        m.fred[id] = await fetchFred(f, id, now, FRED_MACRO[id].cadence === "monthly" ? MACRO.monthlyDays : MACRO.fredDays);
      },
    ]),
    ...YAHOO_MACRO.map((sym): [string, () => Promise<void>] => [
      `yahoo.${sym}`,
      async () => {
        m.yahoo[sym] = await fetchYahoo(f, sym, YAHOO_RANGE[sym] ?? "1y");
      },
    ]),
    [
      "treasury.dts",
      async () => {
        m.tga = nonEmpty(parseDtsTga(await fetchJson(f, DTS_TGA_URL)), "no TGA closing balance");
      },
    ],
    [
      "polymarket",
      async () => {
        if (!fomc) throw new FetchError("no-fomc", "no next FOMC in MACRO_DATES");
        m.odds = parseFedOdds(await fetchJson(f, polymarketFedUrl(fomc.date)), fomc.date);
        if (!m.odds) throw new FetchError("no-event", `no open Fed Decision event for ${fomc.date}`);
      },
    ],
    [
      "defillama.stablecoins",
      async () => {
        const rows = parseStablecoins(await fetchJson(f, STABLES_URL)).totalStablecoinMcapUSD ?? [];
        m.stables = nonEmpty(
          rows.map((r) => ({ date: day(r.t), value: r.v })),
          "no rows",
        );
      },
    ],
    [
      "bitcoin-data.etf",
      async () => {
        if (etfCache && now.getTime() - etfCache.at < MACRO.etfCacheMs && now.getTime() >= etfCache.at) {
          m.etf = etfCache.points;
          return;
        }
        const token = typeof process !== "undefined" ? process.env.BGEOMETRICS_TOKEN?.trim() : undefined;
        const rows = parseBgSeries(await fetchJson(f, `${ETF_URL}${token ? `?token=${encodeURIComponent(token)}` : ""}`));
        m.etf = nonEmpty(
          rows.map((r) => ({ date: day(r.t), value: r.v })),
          "no rows",
        );
        etfCache = { at: now.getTime(), points: m.etf };
      },
    ],
  ];
  const failed = await pool(jobs, MACRO.concurrency, async ([source, run]): Promise<MacroGap | null> => {
    try {
      await run();
      return null;
    } catch (e) {
      return { source, reason: errDetail(e) };
    }
  });
  m.gaps = failed.filter((g): g is MacroGap => g !== null);
  return m;
}

// ─── text for the session ───

const signed = (x: number, dp = 0, unit = "") => {
  const s = Math.abs(x).toFixed(dp);
  return `${x < 0 && Number(s) !== 0 ? "-" : "+"}${s}${unit}`;
};
const na = <T,>(x: T | null | undefined, show: (v: T) => string) => (x == null ? "n/a" : show(x));
/** A change in percentage points, in bp. */
const bp = (pp: number | null, unit = "bp") => na(pp, (v) => signed(v * 100, 0, unit));
const pc = (x: number | null, dp = 2) => na(x, (v) => signed(v, dp, "%"));
const zf = (x: number | null) => na(x, (v) => signed(v, 2));
const prob = (p: number) => `${(p * 100).toFixed(1)}%`;
const usdB = (b: number) => (Math.abs(b) >= 1000 ? `$${(b / 1000).toFixed(3)}T` : `$${b.toFixed(1)}B`);
const dUsdB = (b: number | null) => na(b, (v) => `${v < 0 && Math.abs(v) >= 0.05 ? "-" : "+"}${usdB(Math.abs(v))}`);
const usdShort = (x: number) => (x >= 1e9 ? `$${(x / 1e9).toFixed(1)}B` : x >= 1e6 ? `$${(x / 1e6).toFixed(1)}M` : `$${Math.round(x / 1e3)}k`);
const toB = (s: Point[], per: number) => s.map((p) => ({ date: p.date, value: p.value / per }));

export interface Tell {
  on: boolean | null;
  text: string;
}

const tell = (name: string, x: number | null, on: (x: number) => boolean, show: (x: number) => string, rule: [on: string, off: string]): Tell =>
  x === null ? { on: null, text: name } : { on: on(x), text: `${name} ${show(x)} (${on(x) ? rule[0] : rule[1]})` };

/** The five risk-off conditions (MACRO.tells); `on: null` when an input is missing. */
export function macroTells(m: MacroData): Tell[] {
  const T = MACRO.tells;
  const { WALCL, WDTGAL, RRPONTSYD, BAMLH0A0HYM2 } = m.fred;
  const nl = WALCL && WDTGAL && RRPONTSYD ? netLiquidity(WALCL, WDTGAL, RRPONTSYD) : [];
  const hy = BAMLH0A0HYM2 ? change(BAMLH0A0HYM2, 28) : null;
  const vix = live(m.yahoo["^VIX"])?.z ?? null;
  const move = live(m.yahoo["^MOVE"])?.z ?? null;
  const dxy = live(m.yahoo["DX-Y.NYB"]);
  const zs = [vix, move].filter((x): x is number => x !== null);
  return [
    tell("net liq 4w", change(nl, 28), (x) => x < T.netLiq4wB, dUsdB, [`< ${T.netLiq4wB}`, `>= ${T.netLiq4wB}`]),
    tell("HY OAS 4w", hy === null ? null : hy * 100, (x) => x >= T.hyWiden4wBp, (x) => signed(x, 0, "bp"), [`>= +${T.hyWiden4wBp}bp`, `< +${T.hyWiden4wBp}bp`]),
    tell("VIX/MOVE z1y", zs.length ? Math.max(...zs) : null, (x) => x >= T.volZ, () => `${zf(vix)}/${zf(move)}`, [`>= ${T.volZ}`, `< ${T.volZ}`]),
    tell("DXY 4w", dxy ? pctChange(dxy.series, 28) : null, (x) => x >= T.dxy4wPct, (x) => pc(x, 1), [`>= +${T.dxy4wPct}%`, `< +${T.dxy4wPct}%`]),
    tell("FOMC hike", m.odds?.hike ?? null, (x) => x >= T.fomcMoveProb, prob, [`>= ${T.fomcMoveProb * 100}%`, `< ${T.fomcMoveProb * 100}%`]),
  ];
}

// ─── the macro gate ───

/** One test inside a gate condition; `ok: null` when its input is missing. */
export interface GateTest {
  ok: boolean | null;
  text: string;
}
export type GateState = "open" | "partly" | "closed" | "n/a";
export interface GateCondition {
  key: string;
  name: string;
  /** open: every test with an input passes; partly: some do; closed: none do; n/a: no inputs. */
  state: GateState;
  tests: GateTest[];
}
export interface GateRead {
  date: string;
  open: number;
  /** Conditions with at least one input. */
  of: number;
  partly: number;
  /** Both confirmations open. */
  confirmed: boolean;
}
export type GatePhase = 1 | 2 | 3 | 4;
export interface MacroGate {
  date: string;
  conditions: GateCondition[];
  confirmations: GateCondition[];
  open: number;
  of: number;
  partly: number;
  phase: GatePhase;
  /** Weekly reads, newest first (index 0 is today); a past read has no FOMC odds, so its Fed path uses the 2Y alone. */
  history: GateRead[];
}

/**
 * What each phase means for the plan. The gate times the build-up and the deployment of the dry powder; the prop
 * accounts trade the tape in every phase, longs and shorts, flat sizing. The reading is context for bias and size.
 */
export const GATE_PHASES: Record<GatePhase, string> = {
  1: "bottom: trade the tape on prop, longs and shorts; payouts stack as cash",
  2: "ramp: long holds on funded prop accounts fit; cash stays in stables",
  3: "deploy: dry powder into the bull sleeves in tranches",
  4: "late: conditions closing; take profit on the sleeves, shorts back in play",
};

const upTo = (s: Point[] | null | undefined, d: string) => (s ? s.filter((p) => p.date <= d) : []);
const meanOf = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const maxOf = (xs: number[]) => (xs.length ? Math.max(...xs) : null);
const within = (s: Point[], days: number) => {
  const last = s.at(-1);
  return last ? s.filter((p) => p.date > addDays(last.date, -days)).map((p) => p.value) : [];
};
const test = (ok: boolean | null, text: string): GateTest => ({ ok, text });
const stateOf = (tests: GateTest[]): GateState => {
  const known = tests.filter((t) => t.ok !== null);
  if (!known.length) return "n/a";
  const pass = known.filter((t) => t.ok).length;
  return pass === known.length ? "open" : pass ? "partly" : "closed";
};
const cond = (key: string, name: string, tests: GateTest[]): GateCondition => ({ key, name, state: stateOf(tests), tests });

/** The seven conditions and two confirmations as of `date` (inclusive), from the series in `m` cut at that date. */
export function gateConditions(m: MacroData, date: string, today: string): { conditions: GateCondition[]; confirmations: GateCondition[] } {
  const G = MACRO.gate;
  const F = m.fred;
  const yq = (sym: YahooMacroSymbol) => {
    const q = live(m.yahoo[sym]);
    return q ? upTo(q.series, date) : [];
  };
  const last = (s: Point[]) => s.at(-1)?.value ?? null;
  const sma = (s: Point[]) => (s.length >= G.avgCloses ? meanOf(s.slice(-G.avgCloses).map((p) => p.value)) : null);

  // 1 Fed path
  const hike = date === today && m.odds ? m.odds.hike : null;
  const two = upTo(F.DGS2, date).at(-1);
  const floor = two ? valueAt(upTo(F.DFEDTARL, date), two.date) : null;
  const gap2y = two && floor ? (two.value - floor.value) * 100 : null;
  const fed = cond("fed", "Fed path", [
    test(hike === null ? null : hike < G.fedHikeMax, `next FOMC hike ${hike === null ? "n/a" : prob(hike)} (< ${G.fedHikeMax * 100}%)`),
    test(gap2y === null ? null : gap2y < G.fed2yUnderFloorBp, `2Y vs funds floor ${na(gap2y, (v) => signed(v, 0, "bp"))} (< ${G.fed2yUnderFloorBp}bp: cuts priced)`),
  ]);

  // 2 Real rates
  const tips = upTo(F.DFII10, date);
  const tipsNow = last(tips);
  const tipsAvg = meanOf(within(tips, G.realAvgDays));
  const tipsPeak = maxOf(within(tips, 365));
  const real = cond("real", "Real rates", [
    test(tipsNow === null || tipsAvg === null ? null : tipsNow < tipsAvg, `10Y TIPS ${na(tipsNow, (v) => v.toFixed(2))} vs 26w avg ${na(tipsAvg, (v) => v.toFixed(2))}`),
    test(
      tipsNow === null || tipsPeak === null ? null : (tipsPeak - tipsNow) * 100 >= G.realUnderPeakBp,
      `${na(tipsNow === null || tipsPeak === null ? null : (tipsNow - tipsPeak) * 100, (v) => signed(v, 0, "bp"))} vs 1y peak ${na(tipsPeak, (v) => v.toFixed(2))} (<= -${G.realUnderPeakBp}bp)`,
    ),
  ]);

  // 3 Net liquidity
  const nl = netLiquidity(upTo(F.WALCL, date), upTo(F.WDTGAL, date), upTo(F.RRPONTSYD, date));
  const nl13 = change(nl, 91);
  const bills = upTo(F.WSHOBL, date);
  const bills13 = bills.length ? change(bills, 91) : null;
  const repo = last(upTo(F.RPONTSYD, date));
  const liq = cond("liquidity", "Net liquidity", [
    test(nl13 === null ? null : nl13 > G.netLiq13wB, `13w ${dUsdB(nl13)} (> +$${G.netLiq13wB}B)`),
    test(bills13 === null ? null : bills13 > 0, `Fed bills 13w ${dUsdB(bills13 === null ? null : bills13 / 1000)} (rising)`),
    test(repo === null ? null : repo < G.standingRepoMaxB, `standing repo ${na(repo, usdB)} (< $${G.standingRepoMaxB}B)`),
  ]);

  // 4 Dollar
  const dxy = yq("DX-Y.NYB");
  const dxyNow = last(dxy);
  const dxyAvg = sma(dxy);
  const dxyHigh = maxOf(within(dxy, 365));
  const dxyOff = dxyNow !== null && dxyHigh ? (dxyNow / dxyHigh - 1) * 100 : null;
  const dollar = cond("dollar", "Dollar", [
    test(dxyNow === null || dxyAvg === null ? null : dxyNow < dxyAvg, `DXY ${na(dxyNow, (v) => v.toFixed(1))} vs 200d ${na(dxyAvg, (v) => v.toFixed(1))}`),
    test(dxyOff === null ? null : dxyOff <= -G.dxyUnderHighPct, `${pc(dxyOff, 1)} vs 1y high (<= -${G.dxyUnderHighPct}%)`),
  ]);

  // 5 Global liquidity: central bank balance sheets in dollars on each WALCL Wednesday
  const eur = yq("EURUSD=X");
  const jpy = yq("JPY=X");
  const ecb = upTo(F.ECBASSETSW, date);
  const boj = upTo(F.JPNASSETS, date);
  const glob = upTo(F.WALCL, date).flatMap((w) => {
    const [e, fx, b, y] = [valueAt(ecb, w.date), valueAt(eur, w.date), valueAt(boj, w.date), valueAt(jpy, w.date)];
    // $M/1000, €M/1000 x USD per EUR, ¥100M x 0.1 / JPY per USD: all in $B
    return e && fx && b && y ? [{ date: w.date, value: w.value / 1000 + (e.value / 1000) * fx.value + (b.value * 0.1) / y.value }] : [];
  });
  const glob13 = pctChange(glob, 91);
  const global = cond("global", "Global liquidity", [
    test(glob13 === null ? null : glob13 > G.global13wPct, `Fed+ECB+BoJ in $ ${na(glob.at(-1)?.value, usdB)} 13w ${pc(glob13, 1)} (> ${G.global13wPct}%)`),
  ]);

  // 6 Credit
  const hy = upTo(F.BAMLH0A0HYM2, date);
  const hyNow = last(hy);
  const hyPeak = maxOf(within(hy, 365));
  const hy4 = hy.length ? change(hy, 28) : null;
  const credit = cond("credit", "Credit", [
    test(
      hyNow === null || hyPeak === null ? null : (hyPeak - hyNow) * 100 >= G.hyUnderPeakBp,
      `HY OAS ${na(hyNow, (v) => `${Math.round(v * 100)}bp`)} vs 1y peak ${na(hyPeak, (v) => `${Math.round(v * 100)}bp`)} (<= -${G.hyUnderPeakBp}bp)`,
    ),
    test(hy4 === null ? null : hy4 < 0, `4w ${bp(hy4)} (falling)`),
  ]);

  // 7 Equity risk appetite
  const ndx = yq("^NDX");
  const ndxNow = last(ndx);
  const ndxAvg = sma(ndx);
  const vix = last(yq("^VIX"));
  const equity = cond("equity", "Equity risk appetite", [
    test(ndxNow === null || ndxAvg === null ? null : ndxNow > ndxAvg, `Nasdaq 100 ${na(ndxNow, (v) => v.toFixed(0))} vs 200d ${na(ndxAvg, (v) => v.toFixed(0))}`),
    test(vix === null ? null : vix < G.vixMax, `VIX ${na(vix, (v) => v.toFixed(1))} (< ${G.vixMax})`),
  ]);

  // Confirmations. Stablecoins skip today's partial day.
  const etf = upTo(m.etf, date);
  const etfLast = etf.at(-1);
  const etf4 = etfLast ? etf.filter((p) => p.date > addDays(date, -28)).reduce((a, p) => a + p.value, 0) : null;
  const st = upTo(m.stables, date).filter((p) => p.date < today);
  const st30 = pctChange(st, 30);
  const confirmations = [
    cond("etf", "BTC ETF flows", [
      test(etf4 === null || !etfLast || etfLast.date <= addDays(date, -21) ? null : etf4 > G.etf4w, `4w ${na(etf4, (v) => signed(v, 0, " BTC"))} (> ${G.etf4w})`),
    ]),
    cond("stables", "Stablecoin supply", [test(st30 === null ? null : st30 > G.stables30dPct, `30d ${pc(st30)} (> ${G.stables30dPct}%)`)]),
  ];

  return { conditions: [fed, real, liq, dollar, global, credit, equity], confirmations };
}

const readOf = (date: string, c: ReturnType<typeof gateConditions>): GateRead => ({
  date,
  open: c.conditions.filter((x) => x.state === "open").length,
  of: c.conditions.filter((x) => x.state !== "n/a").length,
  partly: c.conditions.filter((x) => x.state === "partly").length,
  confirmed: c.confirmations.every((x) => x.state === "open"),
});

/** Phase from weekly reads, newest first. */
export function gatePhase(history: GateRead[]): GatePhase {
  const G = MACRO.gate;
  const deployAt = (i: number) => {
    const run = history.slice(i, i + G.deployWeeks);
    return run.length === G.deployWeeks && run.every((r) => r.open >= G.deployAt && r.confirmed);
  };
  const now = history[0];
  if (!now) return 1;
  if (deployAt(0)) return 3;
  if (now.open < G.deployAt && history.some((_, i) => i > 0 && deployAt(i))) return 4;
  return now.open >= G.rampAt ? 2 : 1;
}

/** The gate today plus `MACRO.gate.weeks` weekly reads back, all from the series already collected. */
export function macroGate(m: MacroData, now: Date): MacroGate {
  const today = day(now.getTime());
  const c = gateConditions(m, today, today);
  const history = [readOf(today, c)];
  for (let k = 1; k <= MACRO.gate.weeks; k++) {
    const d = addDays(today, -7 * k);
    history.push(readOf(d, gateConditions(m, d, today)));
  }
  const r = history[0]!;
  return { date: today, ...c, open: r.open, of: r.of, partly: r.partly, phase: gatePhase(history), history };
}

/** One line for the macro block. */
export function gateLine(g: MacroGate): string {
  const conf = g.confirmations.filter((x) => x.state === "open").length;
  const partly = g.conditions.filter((x) => x.state === "partly").map((x) => x.name);
  const four = g.history[4];
  return `${g.open}/7 open${g.of < 7 ? ` (${7 - g.of} n/a)` : ""}${partly.length ? `, partly: ${partly.join(", ")}` : ""} · confirmations ${conf}/2 · phase ${g.phase} (${GATE_PHASES[g.phase]})${four ? ` · 4w ago ${four.open}/7` : ""}`;
}

/** The full gate, condition by condition, for `bun run macro --gate` and the weekly review. */
export function gateLines(g: MacroGate): string[] {
  const mark: Record<GateState, string> = { open: "OPEN  ", partly: "partly", closed: "closed", "n/a": "n/a   " };
  const show = (x: GateCondition, i: string) => `${i.padEnd(3)}${x.name.padEnd(22)}${mark[x.state]}  ${x.tests.map((t) => `${t.ok === null ? "?" : t.ok ? "✓" : "✗"} ${t.text}`).join(" · ")}`;
  return [
    `Macro gate ${g.date}: ${gateLine(g)}`,
    "The gate times the build-up and the dry-powder deployment. It never stops the prop accounts trading the tape: read it as context for bias and size.",
    ...g.conditions.map((x, i) => show(x, String(i + 1))),
    ...g.confirmations.map((x, i) => show(x, `C${i + 1}`)),
    `weekly: ${g.history.map((r) => `${r.date.slice(5)} ${r.open}/${r.of}${r.confirmed ? "+C" : ""}`).join(" · ")}`,
  ];
}

interface Item {
  text: string;
  /** As-of label; printed once after the last of a run of items that share it. */
  at?: string;
}
const joinItems = (items: Item[]) => items.map((x, i) => (x.at && x.at !== items[i + 1]?.at ? `${x.text} [${x.at}]` : x.text)).join(" · ");

/**
 * The digest's macro section, one line per topic: every value carries its as-of date (`[10-29]` dates the items
 * before it on the line), a series past its cadence prints STALE, a missing value prints n/a, and the last line
 * names the sources that failed.
 */
export function macroLines(m: MacroData, now: Date): string[] {
  const today = day(now.getTime());
  const near = (d: string) => Math.abs(msOf(d) - msOf(today)) < 300 * DAY;
  const md = (d: string) => (near(d) ? d.slice(5) : d);
  const mon = (d: string) => `${MONTHS[Number(d.slice(5, 7)) - 1]!.slice(0, 3)}${near(d) ? "" : ` ${d.slice(0, 4)}`}`;
  const stale = (d: string, c: Cadence, limit: number = MACRO.staleDays[c]) => ((msOf(today) - msOf(d)) / DAY > limit ? " STALE" : "");
  const asOf = (d: string, c: Cadence, limit?: number) => `${c === "monthly" ? mon(d) : md(d)}${stale(d, c, limit)}`;
  const F = m.fred;
  const series = (id: FredMacroId) => (F[id]?.length ? F[id]! : null);
  const tagOf = (id: FredMacroId) => {
    const spec: { cadence: Cadence; staleDays?: number } = FRED_MACRO[id];
    return asOf(F[id]!.at(-1)!.date, spec.cadence, spec.staleDays);
  };
  const quoteAt = (q: NonNullable<ReturnType<typeof live>>) => `${md(q.date)}${q.time ? ` ${q.time}Z` : ""}${stale(q.date, "daily")}`;
  const row = (label: string, body: string) => `${label.padEnd(10)}${body}`;

  // policy
  const up = series("DFEDTARU");
  const lo = series("DFEDTARL");
  const moved = up && lastMove(up);
  const rate = (id: FredMacroId, name: string): Item => (series(id) ? { text: `${name} ${F[id]!.at(-1)!.value.toFixed(2)}`, at: tagOf(id) } : { text: `${name} n/a` });
  const sofr = series("SOFR")?.at(-1);
  const iorbThen = sofr && series("IORB") ? valueAt(F.IORB!, sofr.date) : null;
  const policy = joinItems([
    up && lo
      ? {
          text: `Fed funds ${lo.at(-1)!.value.toFixed(2)}-${up.at(-1)!.value.toFixed(2)} (${moved ? `last move ${signed(moved.bp, 0, "bp")} eff ${md(moved.date)}` : `no move since ${md(up[0]!.date)}`})`,
          at: tagOf("DFEDTARU"),
        }
      : { text: "Fed funds n/a" },
    rate("EFFR", "EFFR"),
    rate("IORB", "IORB"),
    rate("SOFR", "SOFR"),
    sofr && iorbThen ? { text: `SOFR-IORB ${bp(sofr.value - iorbThen.value)}`, at: tagOf("SOFR") } : { text: "SOFR-IORB n/a" },
  ]);

  // FOMC and the calendar
  const cal = macroCalendar(now);
  const when = (e: { at: string }) => {
    const days = Math.round((msOf(e.at.slice(0, 10)) - msOf(today)) / DAY);
    return `${WEEKDAYS[new Date(e.at).getUTCDay()]} ${md(e.at.slice(0, 10))} ${e.at.slice(11, 16)}Z (${days ? `${days}d` : "today"})`;
  };
  const fomc = nextFomc(now);
  const o = m.odds;
  const odds = o
    ? `Polymarket (${o.volumeUsd === null ? "volume n/a" : usdShort(o.volumeUsd)}): ${o.outcomes.map((x) => `${x.label} ${prob(x.p)}`).join(" · ")} (hike ${prob(o.hike)}, cut ${prob(o.cut)})`
    : "Polymarket n/a";
  const horizon = now.getTime() + MACRO.calendarDays * DAY;
  const soon = cal.filter((e) => Date.parse(e.at) <= horizon);
  const calendar = [
    ...soon.map((e) => `${e.kind.toUpperCase()} ${when(e)}`),
    ...(soon.some((e) => e.kind === "fomc") ? [] : [`no FOMC in ${MACRO.calendarDays}d`]),
  ].join(" · ");

  // yields
  const level = (id: FredMacroId, name: string, labelled = false): Item => {
    const s = series(id);
    if (!s) return { text: `${name} n/a` };
    const [c1, c4] = [change(s, 7), change(s, 28)];
    return { text: `${name} ${s.at(-1)!.value.toFixed(2)} (${labelled ? `1w ${bp(c1)}, 4w ${bp(c4)}` : `${bp(c1, "")}, ${bp(c4, "")}`})`, at: tagOf(id) };
  };
  const nom = series("DGS10");
  const real = series("DFII10");
  const beDate = nom && real ? [nom.at(-1)!.date, real.at(-1)!.date].sort()[0]! : null;
  const [beNom, beReal] = beDate ? [valueAt(nom!, beDate), valueAt(real!, beDate)] : [null, null];
  const curve = series("T10Y2Y");
  const yields = joinItems([
    level("DGS2", "2Y", true),
    level("DGS10", "10Y"),
    level("DFII10", "real 10Y"),
    beNom && beReal ? { text: `breakeven ${(beNom.value - beReal.value).toFixed(2)}`, at: asOf(beDate!, "daily") } : { text: "breakeven n/a" },
    curve ? { text: `2s10s ${bp(curve.at(-1)!.value)} (${bp(change(curve, 7), "")}, ${bp(change(curve, 28), "")})`, at: tagOf("T10Y2Y") } : { text: "2s10s n/a" },
  ]);
  const tnx = live(m.yahoo["^TNX"]);
  const tenLive = tnx ? `${tnx.price.toFixed(2)} (^TNX ${quoteAt(tnx)}; 1w ${bp(change(tnx.series, 7))}, 4w ${bp(change(tnx.series, 28))})` : "n/a";

  // liquidity
  const W = series("WALCL");
  const G = series("WDTGAL");
  const R = series("RRPONTSYD");
  const nl = W && G && R ? netLiquidity(W, G, R) : [];
  const wed = nl.at(-1)?.date;
  let netLiq = "n/a";
  if (wed) {
    const upTo = (s: Point[], per: number) => toB(s.filter((p) => p.date <= wed), per);
    const parts = (s: Point[]) => `${usdB(s.at(-1)!.value)} (${dUsdB(change(s, 7))}, ${dUsdB(change(s, 28))})`;
    netLiq =
      `${usdB(nl.at(-1)!.value)} (1w ${dUsdB(change(nl, 7))}, 4w ${dUsdB(change(nl, 28))}, 13w ${dUsdB(change(nl, 91))})` +
      ` = Fed assets ${parts(upTo(W!, 1000))} - TGA ${parts(upTo(G!, 1000))} - RRP ${usdB(valueAt(R!, wed)!.value)} [Wed ${asOf(wed, "weekly")}]`;
  }
  const dts = m.tga?.at(-1);
  const wedTga = wed ? G!.find((p) => p.date === wed) : undefined;
  const rrp = R?.at(-1);
  const assets = W?.at(-1);
  const nowcast = [
    dts ? `TGA ${usdB(dts.value / 1000)} [DTS ${asOf(dts.date, "daily")}]${wedTga ? ` (${dUsdB((dts.value - wedTga.value) / 1000)} vs Wed)` : ""}` : "TGA n/a",
    `${rrp ? `RRP ${usdB(rrp.value)} [${asOf(rrp.date, "daily")}]` : "RRP n/a"} -> net liq est. ${dts && rrp && assets ? `${usdB(netLiquidityB(assets.value, dts.value, rrp.value))} (mixed dates)` : "n/a"}`,
  ].join(" · ");
  const res = series("WRBWFRBL");
  const resB = res && toB(res, 1000);
  const reserves = resB ? `${usdB(resB.at(-1)!.value)} (1w ${dUsdB(change(resB, 7))}, 4w ${dUsdB(change(resB, 28))}) [${tagOf("WRBWFRBL")}]` : "n/a";

  // dollar and stress
  const dxy = live(m.yahoo["DX-Y.NYB"]);
  const dollar = dxy
    ? `DXY ${dxy.price.toFixed(2)} (1w ${pc(pctChange(dxy.series, 7), 1)}, 4w ${pc(pctChange(dxy.series, 28), 1)}, z1y ${zf(dxy.z)}) [${quoteAt(dxy)}]`
    : "DXY n/a";
  const hy = series("BAMLH0A0HYM2");
  const hyLast = hy?.at(-1);
  const vol = (sym: YahooMacroSymbol, name: string): Item => {
    const q = live(m.yahoo[sym]);
    return q ? { text: `${name} ${q.price.toFixed(1)} (4w ${na(change(q.series, 28), (v) => signed(v, 1))}, z1y ${zf(q.z)})`, at: quoteAt(q) } : { text: `${name} n/a` };
  };
  const stress = joinItems([
    hy && hyLast
      ? { text: `HY OAS ${Math.round(hyLast.value * 100)}bp (1w ${bp(change(hy, 7))}, 4w ${bp(change(hy, 28))}, z1y ${zf(z1y(hy, hyLast.value, hyLast.date))})`, at: tagOf("BAMLH0A0HYM2") }
      : { text: "HY OAS n/a" },
    vol("^VIX", "VIX"),
    vol("^MOVE", "MOVE"),
  ]);

  // stablecoins and other central banks
  const st = m.stables;
  const stLast = st?.at(-1);
  const stables =
    st && stLast
      ? `${usdB(stLast.value / 1e9)} (7d ${pc(pctChange(st, 7))}, 30d ${pc(pctChange(st, 30))}) [${md(stLast.date)}${stLast.date === today ? ", partial day" : stale(stLast.date, "daily")}]`
      : "n/a";
  const ecb = series("ECBASSETSW");
  const boj = series("JPNASSETS");
  const m2 = series("M2SL");
  const global = joinItems([
    ecb ? { text: `ECB €${(ecb.at(-1)!.value / 1e6).toFixed(3)}T (4w ${pc(pctChange(ecb, 28))}, 13w ${pc(pctChange(ecb, 91))})`, at: tagOf("ECBASSETSW") } : { text: "ECB n/a" },
    boj ? { text: `BoJ ¥${(boj.at(-1)!.value / 1e4).toFixed(1)}T (3m ${pc(monthChange(boj, 3))}, 12m ${pc(monthChange(boj, 12))})`, at: tagOf("JPNASSETS") } : { text: "BoJ n/a" },
    m2 ? { text: `US M2 $${(m2.at(-1)!.value / 1000).toFixed(2)}T (YoY ${pc(yoy(m2))})`, at: tagOf("M2SL") } : { text: "US M2 n/a" },
  ]);

  // last prints: each with the month before it
  const print = (id: FredMacroId, name: string, show: (s: Point[], date: string) => string): Item => {
    const s = series(id);
    if (!s) return { text: `${name} n/a` };
    const prev = addMonths(s.at(-1)!.date, -1);
    return { text: `${name} ${show(s, s.at(-1)!.date)} (${mon(prev)} ${show(s, prev)})`, at: tagOf(id) };
  };
  const level1 = (s: Point[], d: string) => na(atMonth(s, d)?.value, (v) => `${v.toFixed(1)}%`);
  const yoyAt = (s: Point[], d: string) => na(yoy(s, d), (v) => `${v.toFixed(2)}%`);
  const mom = (s: Point[], d: string) => {
    const [a, b] = [atMonth(s, d), atMonth(s, addMonths(d, -1))];
    return a && b ? signed(a.value - b.value, 0, "k") : "n/a";
  };
  const prints = joinItems([
    print("CPIAUCSL", "CPI YoY", yoyAt),
    print("CPILFESL", "core", yoyAt),
    print("PAYEMS", "NFP", mom),
    print("UNRATE", "unemployment", level1),
  ]);

  const tells = macroTells(m);
  const group = (on: boolean | null) => tells.filter((t) => t.on === on).map((t) => t.text);
  const [onT, offT, naT] = [group(true), group(false), group(null)];
  // Counted over the tells that have their inputs: a missing input is neither on nor off.
  const tellLine = `risk-off ${onT.length}/${onT.length + offT.length} on: ${onT.join(" · ") || "none"} | off: ${offT.join(" · ") || "none"}${naT.length ? ` | n/a: ${naT.join(" · ")}` : ""}`;

  return [
    row("policy", policy),
    row("FOMC", `${fomc ? `next ${when(fomc)}` : "next n/a (beyond MACRO_DATES)"} · ${odds}`),
    row("yields", yields),
    row("10Y live", tenLive),
    row("net liq", netLiq),
    row("nowcast", nowcast),
    row("reserves", reserves),
    row("dollar", dollar),
    row("stress", stress),
    row("stables", stables),
    row("global", global),
    row("prints", prints),
    row("calendar", calendar),
    row("tells", tellLine),
    row("gate", gateLine(macroGate(m, now))),
    `macro gaps: ${m.gaps.length ? m.gaps.map((g) => `${g.source} ${g.reason}`).join("; ") : "none"}`,
  ];
}

// ─── report and cache ───

export interface MacroReport {
  /** When the block was collected (ISO). */
  asOf: string;
  lines: string[];
  /** Risk-off tells that are on, of those with their inputs; `items` lists all five. */
  tells: { on: number; of: number; items: Tell[] };
  /** The macro gate: what times the build-up and the deployment (never whether to trade now). */
  gate: MacroGate;
  gaps: MacroGap[];
}

export function macroReport(m: MacroData, now: Date): MacroReport {
  const items = macroTells(m);
  const known = items.filter((t) => t.on !== null);
  return { asOf: now.toISOString(), lines: macroLines(m, now), tells: { on: known.filter((t) => t.on).length, of: known.length, items }, gate: macroGate(m, now), gaps: m.gaps };
}

let cache: { at: number; report: MacroReport } | null = null;
export const resetMacroCache = () => {
  cache = null;
  etfCache = null;
};

/**
 * The block, from a 30-minute in-process cache (MACRO.cacheMs) so repeated calls do not refetch. A run in which every
 * source failed is not cached, and `fresh` skips the cache. `cachedAt` is set when the answer came from it.
 */
export async function getMacro(f: typeof fetch = fetch, now: Date = new Date(), fresh = false): Promise<MacroReport & { cachedAt?: string }> {
  if (!fresh && cache && now.getTime() - cache.at < MACRO.cacheMs && now.getTime() >= cache.at) return { ...cache.report, cachedAt: cache.report.asOf };
  const report = macroReport(await collectMacro(f, now), now);
  if (report.tells.of > 0) cache = { at: now.getTime(), report };
  return report;
}
