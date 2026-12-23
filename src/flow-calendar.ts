// The flow calendar: scheduled flows near a moment, attached to ideas as context. It gates nothing: in the forward-layer
// replay (backtest/flow-replay/calendar.ts, Dec 2021 to Nov 2026) no calendar date filtered the flow-event buys, ETF
// flows followed price instead of leading it, and FOMC moved price 1.6x a normal day without a side. Quarterly options
// expiry was the one date that leaned (+1.8% in the 72h after on BTC, ETH and SOL, 20 events), so it is flagged.
//
//   macro    FOMC decisions (14:00 ET), CPI and NFP (08:30 ET) from src/macro-dates.ts
//   expiry   Deribit's monthly options expiry, the last Friday of the month at 08:00 UTC; quarterly in Mar Jun Sep Dec
//   etf      the last US spot ETF daily net flow (Farside), for BTC and ETH, when the page answers
import { easternToUtc, MACRO_DATES, RELEASE_ET, type MacroKind } from "./macro-dates.ts";
import type { Fetch } from "./http.ts";

const H = 3_600_000;

/** How far ahead and behind an event counts as near: the flow-event hold. */
export const NEAR = "72h";
const NEAR_MS = 72 * H;

export type CalendarEvent = { kind: MacroKind | "expiry" | "expiry_quarterly"; at: string; hours: number };
export type EtfFlow = { asset: "BTC" | "ETH"; day: string; usdM: number };
export type CalendarContext = {
  /** Events within 72h either side, nearest first; hours is negative for ones already past. */
  near: CalendarEvent[];
  nextExpiry: CalendarEvent;
  etf: EtfFlow[];
  line: string;
};

/** Deribit's monthly expiry for the month of `t`: the last Friday at 08:00 UTC. */
export function monthlyExpiry(y: number, m: number): number {
  const last = new Date(Date.UTC(y, m + 1, 0));
  return Date.UTC(y, m, last.getUTCDate() - ((last.getUTCDay() - 5 + 7) % 7), 8);
}

/** The next monthly expiry at or after `now`. */
export function nextExpiry(now: number): { t: number; quarterly: boolean } {
  const d = new Date(now);
  for (let k = 0; k < 3; k++) {
    const y = d.getUTCFullYear(), m = d.getUTCMonth() + k;
    const t = monthlyExpiry(y, m);
    if (t >= now) return { t, quarterly: ((m % 12) + 12) % 12 % 3 === 2 };
  }
  throw new Error("no expiry within three months");
}

function macroEvents(): Array<{ kind: MacroKind; t: number }> {
  const out: Array<{ kind: MacroKind; t: number }> = [];
  for (const kind of Object.keys(MACRO_DATES) as MacroKind[]) for (const d of MACRO_DATES[kind]) out.push({ kind, t: Date.parse(easternToUtc(d, ...RELEASE_ET[kind])) });
  return out;
}

const MON3 = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const strip = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/g, " ").replace(/\s+/g, " ").trim();

/** Farside's flow table: one row per US trading day, the last cell the day's total in $m, "(x)" negative. */
export function parseFarside(html: string): Array<{ day: number; usdM: number }> {
  const rows: Array<{ day: number; usdM: number }> = [];
  for (const tr of html.split(/<tr[\s>]/i).slice(1)) {
    const cells = [...tr.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) => strip(m[1]!));
    if (cells.length < 3) continue;
    const dm = /^(\d{1,2}) ([A-Z][a-z]{2}) (\d{4})$/.exec(cells[0]!);
    if (!dm || !MON3.includes(dm[2]!)) continue;
    const raw = cells.at(-1)!.replace(/,/g, "");
    const v = raw === "-" || raw === "" ? 0 : /^\((.+)\)$/.test(raw) ? -Number(raw.slice(1, -1)) : Number(raw);
    if (Number.isFinite(v)) rows.push({ day: Date.UTC(+dm[3]!, MON3.indexOf(dm[2]!), +dm[1]!), usdM: v });
  }
  return rows.sort((a, b) => a.day - b.day);
}

const FARSIDE: Record<EtfFlow["asset"], string> = { BTC: "https://farside.co.uk/bitcoin-etf-flow-all-data/", ETH: "https://farside.co.uk/ethereum-etf-flow-all-data/" };

/** The last published daily flow per asset. A page that fails is left out, never guessed. */
export async function etfFlows(f: Fetch = fetch, timeoutMs = 8000): Promise<EtfFlow[]> {
  const out: EtfFlow[] = [];
  await Promise.all((Object.keys(FARSIDE) as EtfFlow["asset"][]).map(async (asset) => {
    try {
      const r = await f(FARSIDE[asset], { headers: { "user-agent": "Mozilla/5.0", accept: "text/html" }, signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) return;
      const last = parseFarside(await r.text()).at(-1);
      if (last) out.push({ asset, day: new Date(last.day).toISOString().slice(0, 10), usdM: last.usdM });
    } catch {
      /* left out */
    }
  }));
  return out.sort((a, b) => a.asset.localeCompare(b.asset));
}

/** The last five published trading days per asset, summed, dated by the newest. Fewer than five rows is no reading. */
export async function etfWeek(f: Fetch = fetch, timeoutMs = 8000): Promise<{ week: Partial<Record<EtfFlow["asset"], { usdM: number; t: number }>>; errors: string[] }> {
  const week: Partial<Record<EtfFlow["asset"], { usdM: number; t: number }>> = {};
  const errors: string[] = [];
  await Promise.all((Object.keys(FARSIDE) as EtfFlow["asset"][]).map(async (asset) => {
    try {
      const r = await f(FARSIDE[asset], { headers: { "user-agent": "Mozilla/5.0", accept: "text/html" }, signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) return void errors.push(`farside ${asset}: HTTP ${r.status}`);
      const rows = parseFarside(await r.text()).slice(-5);
      if (rows.length < 5) return void errors.push(`farside ${asset}: ${rows.length} row(s)`);
      week[asset] = { usdM: rows.reduce((s, x) => s + x.usdM, 0), t: rows.at(-1)!.day };
    } catch (e) {
      errors.push(`farside ${asset}: ${(e as Error).message}`);
    }
  }));
  return { week, errors };
}

const ago = (h: number) => {
  const a = Math.abs(h);
  const s = a >= 48 ? `${Math.round(a / 24)}d` : `${Math.round(a)}h`;
  return h >= 0 ? `in ${s}` : `${s} ago`;
};
const NAMES: Record<CalendarEvent["kind"], string> = { fomc: "FOMC", cpi: "CPI", nfp: "NFP", expiry: "monthly options expiry", expiry_quarterly: "quarterly options expiry" };

export function calendarContext(now: number, etf: EtfFlow[] = []): CalendarContext {
  const near: CalendarEvent[] = [];
  for (const e of macroEvents()) if (Math.abs(e.t - now) <= NEAR_MS) near.push({ kind: e.kind, at: new Date(e.t).toISOString(), hours: (e.t - now) / H });
  const d = new Date(now);
  for (const m of [d.getUTCMonth() - 1, d.getUTCMonth(), d.getUTCMonth() + 1]) {
    const t = monthlyExpiry(d.getUTCFullYear(), m);
    if (Math.abs(t - now) <= NEAR_MS) near.push({ kind: ((m % 12) + 12) % 12 % 3 === 2 ? "expiry_quarterly" : "expiry", at: new Date(t).toISOString(), hours: (t - now) / H });
  }
  near.sort((a, b) => Math.abs(a.hours) - Math.abs(b.hours));
  const nx = nextExpiry(now);
  const nextExp: CalendarEvent = { kind: nx.quarterly ? "expiry_quarterly" : "expiry", at: new Date(nx.t).toISOString(), hours: (nx.t - now) / H };
  const parts = near.map((e) => `${NAMES[e.kind]} ${ago(e.hours)}`);
  if (!near.some((e) => e.kind.startsWith("expiry"))) parts.push(`next ${NAMES[nextExp.kind]} ${ago(nextExp.hours)}`);
  for (const x of etf) parts.push(`${x.asset} ETF flow ${x.usdM >= 0 ? "+" : "-"}$${Math.abs(x.usdM).toFixed(0)}M on ${x.day}`);
  return { near, nextExpiry: nextExp, etf, line: parts.join("; ") || "no scheduled flow within 72h" };
}

/** The context for one coin: the ETF flow only on its own asset. */
export function forCoin(ctx: CalendarContext, coin: string): CalendarContext {
  const etf = ctx.etf.filter((x) => x.asset === coin);
  if (etf.length === ctx.etf.length) return ctx;
  const line = ctx.line.split("; ").filter((p) => !/ETF flow/.test(p) || etf.some((x) => p.startsWith(`${x.asset} `))).join("; ");
  return { ...ctx, etf, line: line || "no scheduled flow within 72h" };
}

