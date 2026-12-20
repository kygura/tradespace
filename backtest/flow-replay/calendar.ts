// The forward layer: scheduled and announced flows, tested alone and as a condition on the two flow-event buys
// (src/flow-events.ts). Sources (fetch-calendar.sh), each optional:
//
//   fomc      decision days (statement 14:00 ET): 2022-2025 listed below, 2026 from src/macro-dates.ts, each checked
//             against the Fed's calendar page when it was fetched
//   cpi       CPI release days (08:30 ET) parsed from the BLS release schedule pages
//   expiry    Deribit's monthly options expiry, the last Friday of each month at 08:00 UTC (quarterly: Mar Jun Sep Dec)
//   etf       US spot BTC and ETH ETF daily net flows (Farside), read as known at 02:00 UTC the next day; extremes are the
//             top and bottom 10% of the trailing 120 trading days
//   strategy  Strategy's SEC 8-K filings (its weekly BTC purchases are announced in them)
//
// Alone: for every event and coin, the 24h move's size against an ordinary 24h (outsized or not), the 72h drift after
// and the 72h drift before, both against an ordinary hour. Coins move together, so t is taken over events, each the
// mean of its coins. Conditioning: the climax and flush buys from events.csv (same run), split by each calendar flag.
//
// Usage: bun run backtest/flow-replay/calendar.ts <data-dir> <events.csv> <out-dir> [core coins] [check coins]
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { easternToUtc, MACRO_DATES } from "../../src/macro-dates.ts";
import { hourly, type Bar } from "./events.ts";

const H = 3_600_000;
const DAY = 24 * H;
const CORE = (process.argv[5] ?? "BTC,ETH,SOL").split(",");
const CHECK = (process.argv[6] ?? "XRP,DOGE,ZEC,HYPE").split(",").filter(Boolean);

/** FOMC decision days 2022-2025 (second day of each meeting), from the Fed's published calendars. */
const FOMC_PAST = [
  "2022-01-26", "2022-03-16", "2022-05-04", "2022-06-15", "2022-07-27", "2022-09-21", "2022-11-02", "2022-12-14",
  "2023-02-01", "2023-03-22", "2023-05-03", "2023-06-14", "2023-07-26", "2023-09-20", "2023-11-01", "2023-12-13",
  "2024-01-31", "2024-03-20", "2024-05-01", "2024-06-12", "2024-07-31", "2024-09-18", "2024-11-07", "2024-12-18",
  "2025-01-29", "2025-03-19", "2025-05-07", "2025-06-18", "2025-07-30", "2025-09-17", "2025-10-29", "2025-12-10",
];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MON3 = MONTHS.map((m) => m.slice(0, 3));

const strip = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : null);
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const sd = (xs: number[]) => { const m = mean(xs); return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, xs.length - 1)); };
const tstat = (xs: number[]) => (xs.length > 2 ? mean(xs) / (sd(xs) / Math.sqrt(xs.length)) : NaN);
const rd = (x: number, d = 4) => (Number.isFinite(x) ? +x.toFixed(d) : null);

type Ev = { t: number; label?: string };

function fomcEvents(cal: string, log: string[]): Ev[] {
  const dates = [...FOMC_PAST, ...MACRO_DATES.fomc.filter((d) => d < "2027")];
  const page = read(join(cal, "fomc.html"));
  if (page) {
    const text = strip(page);
    const miss = dates.filter((d) => {
      const [, m, day] = d.split("-").map(Number) as [number, number, number];
      return !new RegExp(`(${MONTHS[m - 1]}|${MON3[m - 1]})[^0-9]{0,20}\\d{1,2}\\s*-\\s*${day}\\b`).test(text) && !new RegExp(`/${MONTHS[m - 1]}[^0-9]{0,6}\\d{1,2}\\s*-\\s*${day}\\b`).test(text);
    });
    log.push(`fomc: ${dates.length} dates, ${dates.length - miss.length} found on the Fed page${miss.length ? `; not found: ${miss.join(" ")}` : ""}`);
  } else log.push(`fomc: ${dates.length} dates, Fed page not fetched (unchecked)`);
  return dates.map((d) => ({ t: Date.parse(easternToUtc(d, 14, 0)), label: d }));
}

function cpiEvents(cal: string, log: string[]): Ev[] {
  const out = new Set<string>();
  const re = /(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),\s+([A-Z][a-z]+)\s+(\d{1,2}),\s+(\d{4})/g;
  for (const y of [2022, 2023, 2024, 2025, 2026]) {
    const page = read(join(cal, `bls-${y}.html`));
    if (!page) { log.push(`cpi ${y}: page missing`); continue; }
    const text = strip(page);
    let last: string | null = null;
    let n = 0;
    // Walk dates and release names in page order: each CPI release takes the last date before it.
    const tokens = text.split(/(?=(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),\s+[A-Z][a-z]+\s+\d{1,2},\s+\d{4})|(?=Consumer Price Index)/);
    for (const tok of tokens) {
      const m = new RegExp(re.source).exec(tok);
      if (m && tok.startsWith(m[0])) last = `${m[3]}-${String(MONTHS.indexOf(m[1]!) + 1).padStart(2, "0")}-${m[2]!.padStart(2, "0")}`;
      if (tok.startsWith("Consumer Price Index") && last && !last.includes("-00-") && !out.has(last)) { out.add(last); n++; }
    }
    log.push(`cpi ${y}: ${n} release days`);
  }
  return [...out].sort().map((d) => ({ t: Date.parse(easternToUtc(d, 8, 30)), label: d }));
}

function expiryEvents(from: number, to: number): Array<Ev & { quarterly: boolean }> {
  const out: Array<Ev & { quarterly: boolean }> = [];
  for (let d = new Date(from); d.getTime() < to; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) {
    const y = d.getUTCFullYear(), m = d.getUTCMonth();
    const last = new Date(Date.UTC(y, m + 1, 0));
    const back = (last.getUTCDay() - 5 + 7) % 7;
    out.push({ t: Date.UTC(y, m, last.getUTCDate() - back, 8), quarterly: m % 3 === 2, label: `${y}-${m + 1}` });
  }
  return out;
}

/** Farside's table: a row per US trading day, the last cell the day's total in $m, "(x)" negative. */
function farside(cal: string, file: string, log: string[]): Array<{ day: number; flow: number }> {
  const page = read(join(cal, file));
  if (!page) { log.push(`${file}: missing`); return []; }
  const rows: Array<{ day: number; flow: number }> = [];
  for (const tr of page.split(/<tr[\s>]/i).slice(1)) {
    const cells = [...tr.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) => strip(m[1]!));
    if (cells.length < 3) continue;
    const dm = /^(\d{1,2}) ([A-Z][a-z]{2}) (\d{4})$/.exec(cells[0]!);
    if (!dm || !MON3.includes(dm[2]!)) continue;
    const raw = cells.at(-1)!.replace(/,/g, "");
    const v = raw === "-" || raw === "" ? 0 : /^\((.+)\)$/.test(raw) ? -Number(raw.slice(1, -1)) : Number(raw);
    if (!Number.isFinite(v)) continue;
    rows.push({ day: Date.UTC(+dm[3]!, MON3.indexOf(dm[2]!), +dm[1]!), flow: v });
  }
  rows.sort((a, b) => a.day - b.day);
  log.push(`${file}: ${rows.length} days${rows.length ? ` from ${new Date(rows[0]!.day).toISOString().slice(0, 10)}` : ""}`);
  return rows;
}

function strategyFilings(cal: string, log: string[]): Ev[] {
  const raw = read(join(cal, "strategy-8k.json"));
  if (!raw) { log.push("strategy: missing"); return []; }
  const r = JSON.parse(raw).filings?.recent ?? {};
  const out: Ev[] = [];
  (r.form ?? []).forEach((f: string, i: number) => {
    if (f !== "8-K") return;
    // EDGAR's acceptance time is US Eastern wall clock.
    const a = String(r.acceptanceDateTime?.[i] ?? "");
    const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/.exec(a);
    const t = m ? Date.parse(easternToUtc(m[1]!, +m[2]!, +m[3]!)) : Date.parse(`${r.filingDate[i]}T13:00:00Z`);
    if (t >= Date.UTC(2021, 11, 1)) out.push({ t, label: r.filingDate[i] });
  });
  log.push(`strategy: ${out.length} 8-K filings since Dec 2021`);
  return out.sort((a, b) => a.t - b.t);
}

type Coin = { coin: string; bars: Bar[]; idx: Map<number, number>; base: { abs24: number; d72: number; up72: number } };

function loadCoin(dataDir: string, coin: string): Coin | null {
  const bars = hourly(join(dataDir, "fut15", `${coin}USDT`));
  if (bars.length < 2000) return null;
  const idx = new Map(bars.map((b, i) => [b.t, i]));
  const r24: number[] = [], r72: number[] = [];
  for (let i = 0; i + 72 < bars.length; i++) { r24.push(bars[i + 23]!.c / bars[i]!.o - 1); r72.push(bars[i + 71]!.c / bars[i]!.o - 1); }
  return { coin, bars, idx, base: { abs24: mean(r24.map(Math.abs)), d72: mean(r72), up72: r72.filter((x) => x > 0).length / r72.length } };
}

/** The bar that opens at or after t (events between bars enter at the next hour). */
function at(c: Coin, t: number): number | null {
  const i = c.idx.get(Math.ceil(t / H) * H);
  return i != null && i >= 72 && i + 72 < c.bars.length ? i : null;
}

function measure(events: Ev[], coins: Coin[]) {
  const per: Array<{ size: number; after: number; before: number; up: number }> = [];
  for (const e of events) {
    const xs = coins.map((c) => {
      const i = at(c, e.t);
      if (i == null) return null;
      const b = c.bars;
      return { size: Math.abs(b[i + 23]!.c / b[i]!.o - 1) / c.base.abs24, after: b[i + 71]!.c / b[i]!.o - 1 - c.base.d72, before: b[i - 1]!.c / b[i - 72]!.c - 1 - c.base.d72, up: b[i + 71]!.c > b[i]!.o ? 1 : 0 };
    }).filter((x): x is NonNullable<typeof x> => x != null);
    if (xs.length) per.push({ size: mean(xs.map((x) => x.size)), after: mean(xs.map((x) => x.after)), before: mean(xs.map((x) => x.before)), up: mean(xs.map((x) => x.up)) });
  }
  if (!per.length) return null;
  return {
    events: per.length,
    size24hVsNormal: rd(mean(per.map((x) => x.size)), 2),
    after72hExcess: rd(mean(per.map((x) => x.after))), afterT: rd(tstat(per.map((x) => x.after)), 2),
    before72hExcess: rd(mean(per.map((x) => x.before))), beforeT: rd(tstat(per.map((x) => x.before)), 2),
    up72h: rd(mean(per.map((x) => x.up)), 2),
  };
}

function run(dataDir: string, eventsCsv: string, outDir: string) {
  const cal = join(dataDir, "cal");
  const log: string[] = [];
  const core = CORE.map((c) => loadCoin(dataDir, c)).filter((c): c is Coin => !!c);
  const check = CHECK.map((c) => loadCoin(dataDir, c)).filter((c): c is Coin => !!c);
  const from = core[0]!.bars[0]!.t, to = core[0]!.bars.at(-1)!.t;

  const fomc = fomcEvents(cal, log), cpi = cpiEvents(cal, log), exp = expiryEvents(from, to), mstr = strategyFilings(cal, log);
  const btcEtf = farside(cal, "farside-btc.html", log), ethEtf = farside(cal, "farside-eth.html", log);
  const known = (d: number) => d + DAY + 2 * H;
  const extremes = (rows: Array<{ day: number; flow: number }>) => {
    const hi: Ev[] = [], lo: Ev[] = [];
    rows.forEach((r, k) => {
      if (k < 120) return;
      const w = rows.slice(k - 120, k).map((x) => x.flow);
      const rank = w.filter((x) => x < r.flow).length / w.length;
      if (rank >= 0.9) hi.push({ t: known(r.day) });
      if (rank <= 0.1) lo.push({ t: known(r.day) });
    });
    return { hi, lo };
  };
  const be = extremes(btcEtf), ee = extremes(ethEtf);
  const pick = (names: string[]) => core.filter((c) => names.includes(c.coin));

  const alone: Record<string, unknown> = {
    fomc: { core: measure(fomc, core), check: measure(fomc, check) },
    cpi: { core: measure(cpi, core), check: measure(cpi, check) },
    expiry_monthly: { core: measure(exp.filter((e) => !e.quarterly), core), check: measure(exp.filter((e) => !e.quarterly), check) },
    expiry_quarterly: { core: measure(exp.filter((e) => e.quarterly), core), check: measure(exp.filter((e) => e.quarterly), check) },
    strategy_8k: { btc: measure(mstr, pick(["BTC"])), core: measure(mstr, core) },
    btc_etf_inflow_top10: { btc: measure(be.hi, pick(["BTC"])), core: measure(be.hi, core) },
    btc_etf_outflow_bottom10: { btc: measure(be.lo, pick(["BTC"])), core: measure(be.lo, core) },
    eth_etf_inflow_top10: { eth: measure(ee.hi, pick(["ETH"])) },
    eth_etf_outflow_bottom10: { eth: measure(ee.lo, pick(["ETH"])) },
  };

  // Funding settlement hours (00, 08, 16 UTC on Binance): the return of the hour that ends at a settlement vs the rest.
  const settle: number[] = [], other: number[] = [];
  for (const c of core) for (const b of c.bars) { const r = b.c / b.o - 1; ((new Date(b.t + H).getUTCHours() % 8) === 0 ? settle : other).push(r); }
  alone.funding_settlement_hour = { hours: settle.length, meanSettle: rd(mean(settle), 5), meanOther: rd(mean(other), 5), t: rd((mean(settle) - mean(other)) / Math.sqrt(sd(settle) ** 2 / settle.length + sd(other) ** 2 / other.length), 2) };

  // Conditioning: the two buys from the events replay.
  const rows = (read(eventsCsv) ?? "").split("\n").slice(1).map((l) => l.split(",")).filter((r) => r.length >= 6)
    .map((r) => ({ type: r[0]!, coin: r[1]!, t: Date.parse(r[2]!), side: +r[3]!, r72: +r[5]! }));
  const all = [...core, ...check];
  const baseOf = new Map(all.map((c) => [c.coin, c.base.d72]));
  const within = (evs: Ev[], t: number, before: number, after: number) => evs.some((e) => e.t >= t - before && e.t <= t + after);
  const lastFlow = (rs: Array<{ day: number; flow: number }>, t: number) => { let f: number | null = null; for (const r of rs) if (known(r.day) <= t) f = r.flow; return f; };
  const macro = [...fomc, ...cpi];
  const conditioning: Record<string, unknown> = {};
  for (const type of ["climax_cont_long", "oi_flush_long_12", "oi_flush_long_8"]) {
    const ev = rows.filter((r) => r.type === type && baseOf.has(r.coin)).map((r) => ({ ...r, ex: r.r72 - r.side * baseOf.get(r.coin)! }));
    const flags: Record<string, (r: (typeof ev)[number]) => boolean | null> = {
      macro_in_last_72h: (r) => within(macro, r.t, 72 * H, 0),
      macro_in_next_72h: (r) => within(macro, r.t, 0, 72 * H),
      expiry_within_72h: (r) => within(exp, r.t, 72 * H, 72 * H),
      strategy_8k_last_7d: (r) => within(mstr, r.t, 7 * DAY, 0),
      etf_last_day_inflow: (r) => {
        const rs = r.coin === "ETH" ? ethEtf : r.coin === "BTC" ? btcEtf : null;
        if (!rs?.length || r.t < known(rs[0]!.day)) return null;
        const f = lastFlow(rs, r.t);
        return f == null ? null : f > 0;
      },
    };
    const out: Record<string, unknown> = { n: ev.length, excess72h: rd(mean(ev.map((x) => x.ex))) };
    for (const [name, fn] of Object.entries(flags)) {
      const yes = ev.filter((r) => fn(r) === true).map((r) => r.ex), no = ev.filter((r) => fn(r) === false).map((r) => r.ex);
      out[name] = { yes: { n: yes.length, excess72h: rd(mean(yes)), t: rd(tstat(yes), 2) }, no: { n: no.length, excess72h: rd(mean(no)), t: rd(tstat(no), 2) } };
    }
    conditioning[type] = out;
  }

  mkdirSync(outDir, { recursive: true });
  const res = { generated: new Date().toISOString(), sources: log, alone, conditioning };
  writeFileSync(join(outDir, "calendar.json"), JSON.stringify(res, null, 2));
  console.log(JSON.stringify(res, null, 1));
}

if (import.meta.main) run(process.argv[2] ?? "data", process.argv[3] ?? "out/events.csv", process.argv[4] ?? "out");
