// Forced-flow events: rare, violent moments where positioning is forced out, ranked by how rare they are and how much
// they pay against an ordinary hour. Binance public data (fetch.sh): perp and spot 15m klines, 5m open interest,
// funding settlements. Every event is read at an hour's close from past data only and entered at the next hour's open.
//
//   oi_flush        24h OI change <= -8% (also -5%, -12%) with price down: long. Price up: short.
//   oi_flush_neg    the long flush with the last funding settlement below zero.
//   cascade         a 1h move of 4+ sigma (30-day hourly) with 1h OI down 2%+: fade it (down: long, up: short).
//   cascade_disc    the down cascade with perp trading 5+ bp under spot at its close.
//   climax          a 1h move of 4+ sigma on 6x the 30-day mean volume, OI not down: fade it.
//   funding_x       a settlement in the top or bottom 1% of 180 days: fade the paying side.
//   basis_x         perp premium to spot in the top or bottom 1% of 90 days of hours: fade it.
//   crowding        24h OI change >= +15% with |24h price change| < 2%: reported as long (raw drift).
//   *_cont_*        the same squeeze and climax events traded with the move instead of against it, with their own
//                   stops, because the first run showed fading them lost.
//
// One event per type and coin per 72h. For each: count and events a year, signed return at 24h, 72h and 7d against the
// same side at every hour (baseline), hit rate, t of the excess, the 72h best and worst excursions, the share that ran
// 3x further for than against, a split by the close against its 200-day average, the same hold entered 4h late, and one simple trade: stop 0.25 daily ATR past the last 24h's extreme, out at 72h or
// the stop (a bar that reaches the stop counts as stopped), 0.12% round trip. Split by coin and by year.
//
// Usage: bun run backtest/flow-replay/events.ts <data-dir> <out-dir> [core coins] [check coins]
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const H = 3_600_000;
const FEE = 0.0012;
const DECLUSTER = 72;
const HZ = [24, 72, 168];
const CORE = (process.argv[4] ?? "BTC,ETH,SOL").split(",");
const CHECK = (process.argv[5] ?? "XRP,DOGE").split(",").filter(Boolean);

export type Bar = { t: number; o: number; h: number; l: number; c: number; qv: number };
const ms = (t: number) => (t > 1e14 ? Math.floor(t / 1000) : t);

export function csvRows(dir: string): string[][] {
  if (!existsSync(dir)) return [];
  const rows: string[][] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".csv")).sort())
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      const r = line.trim().split(",");
      if (r.length > 2 && /^\d/.test(r[0]!)) rows.push(r);
    }
  return rows;
}
/** Hourly bars from 15m klines, complete hours only. */
export function hourly(dir: string): Bar[] {
  const k = new Map<number, number[]>();
  for (const r of csvRows(dir)) k.set(ms(+r[0]!), [+r[1]!, +r[2]!, +r[3]!, +r[4]!, +r[7]!]);
  const by = new Map<number, Array<[number, number[]]>>();
  for (const [t, v] of [...k.entries()].sort((x, y) => x[0] - y[0])) {
    const h0 = Math.floor(t / H) * H;
    (by.get(h0) ?? by.set(h0, []).get(h0)!).push([t, v]);
  }
  const out: Bar[] = [];
  for (const [t, q] of [...by.entries()].sort((x, y) => x[0] - y[0])) {
    if (q.length !== 4) continue;
    out.push({ t, o: q[0]![1][0]!, h: Math.max(...q.map((x) => x[1][1]!)), l: Math.min(...q.map((x) => x[1][2]!)), c: q[3]![1][3]!, qv: q.reduce((s, x) => s + x[1][4]!, 0) });
  }
  return out;
}
export function oiSeries(dir: string): Array<{ t: number; oi: number }> {
  const out: Array<{ t: number; oi: number }> = [];
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".csv")).sort())
    for (const line of readFileSync(join(dir, f), "utf8").split("\n").slice(1)) {
      const r = line.split(",");
      const t = Date.parse((r[0] ?? "").replace(" ", "T") + "Z");
      if (Number.isFinite(t) && +r[2]! > 0) out.push({ t, oi: +r[2]! });
    }
  return out.sort((a, b) => a.t - b.t);
}
export function fundingSeries(dir: string) {
  return csvRows(dir).map((r) => ({ t: ms(+r[0]!), rate: +r[2]! })).filter((x) => Number.isFinite(x.rate)).sort((a, b) => a.t - b.t);
}
export const lowerBound = <T extends { t: number }>(a: T[], t: number) => {
  let lo = 0, hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m]!.t < t) lo = m + 1; else hi = m; }
  return lo;
};
/** Last value at or before t. */
const asOf = <T extends { t: number }>(a: T[], t: number): T | undefined => a[lowerBound(a, t + 1) - 1];
const rank = (xs: number[], x: number) => xs.filter((y) => y < x).length / xs.length;

type Ev = { type: string; coin: string; t: number; side: 1 | -1; idx: number };
type Row = Ev & { ret: Record<number, number>; mfe: number; mae: number; r: number | null; year: number; regime: "above" | "below" | null; lag4: number };

function run(dataDir: string, outDir: string) {
  const coins = [...CORE, ...CHECK];
  const rows: Row[] = [];
  const base: Record<string, Record<number, { up: number[] }>> = {};
  const span: Record<string, number> = {};

  for (const coin of coins) {
    const s = `${coin}USDT`;
    const fut = hourly(join(dataDir, "fut15", s));
    if (fut.length < 2000) { console.log(`${coin}: too little data (${fut.length} hours)`); continue; }
    const spot = hourly(join(dataDir, "spot15", s));
    const spotAt = new Map(spot.map((b) => [b.t, b.c]));
    const oi = oiSeries(join(dataDir, "metrics", s));
    const fund = fundingSeries(join(dataDir, "funding", s));
    const n = fut.length;
    const oiAt = (t: number) => { const x = asOf(oi, t); return x && t - x.t <= H ? x.oi : NaN; };
    // Hour i is read at its close, fut[i].t + H.
    const close = (i: number) => fut[i]!.t + H;
    const oiNow = fut.map((_, i) => oiAt(close(i)));
    const lr = fut.map((b, i) => (i ? Math.log(b.c / fut[i - 1]!.c) : 0));
    const basis = fut.map((b) => { const sc = spotAt.get(b.t); return sc ? b.c / sc - 1 : NaN; });
    // Regime: the close against its 200-day average of hourly closes taken every 24h (null for the first 200 days).
    const sma200 = (i: number) => { if (i < 24 * 199) return NaN; let s = 0; for (let k = 0; k < 200; k++) s += fut[i - 24 * k]!.c; return s / 200; };

    // Baseline: every hour with a full week ahead, signed returns from the next open.
    base[coin] = {};
    for (const h of HZ) base[coin]![h] = { up: [] };
    for (let i = 720; i + 1 + 168 < n; i++) {
      const e = fut[i + 1]!.o;
      for (const h of HZ) base[coin]![h]!.up.push(fut[i + h]!.c / e - 1);
    }
    span[coin] = (fut[n - 1]!.t - fut[720]!.t) / (365 * 24 * H);

    const evs: Ev[] = [];
    const add = (type: string, i: number, side: 1 | -1) => evs.push({ type, coin, t: close(i), side, idx: i });
    let fi = 0;
    for (let i = 720; i + 1 + 168 + 4 < n; i++) {
      const p24 = fut[i]!.c / fut[i - 24]!.c - 1;
      const oi24 = oiNow[i]! / oiNow[i - 24]! - 1;
      const oi1 = oiNow[i]! / oiNow[i - 1]! - 1;
      const win = lr.slice(i - 720, i);
      const mu = win.reduce((a, b) => a + b, 0) / win.length;
      const sd = Math.sqrt(win.reduce((a, b) => a + (b - mu) ** 2, 0) / win.length);
      const z = sd > 0 ? lr[i]! / sd : 0;
      const vMean = fut.slice(i - 720, i).reduce((a, b) => a + b.qv, 0) / 720;
      const lastFund = asOf(fund, close(i));

      if (Number.isFinite(oi24)) {
        for (const th of [0.05, 0.08, 0.12]) {
          if (oi24 <= -th && p24 < 0) add(`oi_flush_long_${th * 100}`, i, 1);
          if (oi24 <= -th && p24 > 0) add(`oi_flush_short_${th * 100}`, i, -1);
          if (oi24 <= -th && p24 > 0) add(`squeeze_cont_long_${th * 100}`, i, 1);
        }
        if (oi24 <= -0.08 && p24 < 0 && lastFund && lastFund.rate < 0) add("oi_flush_neg_funding", i, 1);
        if (oi24 >= 0.15 && Math.abs(p24) < 0.02) add("crowding_long", i, 1);
      }
      if (Math.abs(z) >= 4 && Number.isFinite(oi1)) {
        if (oi1 <= -0.02) {
          add(z < 0 ? "cascade_long" : "cascade_short", i, z < 0 ? 1 : -1);
          if (z < 0 && basis[i]! <= -0.0005) add("cascade_disc_long", i, 1);
        }
        if (fut[i]!.qv >= 6 * vMean && oi1 > -0.02) {
          add(z < 0 ? "climax_long" : "climax_short", i, z < 0 ? 1 : -1);
          add(z < 0 ? "climax_cont_short" : "climax_cont_long", i, z < 0 ? -1 : 1);
        }
      }
      const bw = basis.slice(i - 2160 > 0 ? i - 2160 : 0, i).filter(Number.isFinite);
      if (bw.length >= 1000 && Number.isFinite(basis[i]!)) {
        const r = rank(bw, basis[i]!);
        if (r >= 0.99) add("basis_high_short", i, -1);
        if (r <= 0.01) add("basis_low_long", i, 1);
      }
      // Funding settlements that land inside this hour.
      while (fi < fund.length && fund[fi]!.t < fut[i]!.t) fi++;
      for (let j = fi; j < fund.length && fund[j]!.t < close(i); j++) {
        const hist = fund.filter((x) => x.t < fund[j]!.t && x.t >= fund[j]!.t - 180 * 24 * H).map((x) => x.rate);
        if (hist.length < 200) continue;
        const r = rank(hist, fund[j]!.rate);
        if (r >= 0.99) add("funding_high_short", i, -1);
        if (r <= 0.01) add("funding_low_long", i, 1);
      }
    }

    // One per type and coin per 72h, then measure.
    const last: Record<string, number> = {};
    for (const ev of evs.sort((a, b) => a.t - b.t)) {
      if (last[ev.type] != null && ev.t - last[ev.type]! < DECLUSTER * H) continue;
      last[ev.type] = ev.t;
      const i = ev.idx, e = fut[i + 1]!.o;
      const ret: Record<number, number> = {};
      for (const h of HZ) ret[h] = ev.side * (fut[i + h]!.c / e - 1);
      let mfe = 0, mae = 0;
      for (let j = i + 1; j <= i + 72; j++) {
        const fav = ev.side > 0 ? fut[j]!.h / e - 1 : 1 - fut[j]!.l / e;
        const adv = ev.side > 0 ? fut[j]!.l / e - 1 : 1 - fut[j]!.h / e;
        mfe = Math.max(mfe, fav); mae = Math.min(mae, adv);
      }
      // Simple trade: stop past the last 24h extreme by 0.25 daily ATR, out at 72h or the stop.
      const atrD = fut.slice(i - 24 * 14, i).reduce((a, b) => a + (b.h - b.l), 0) / 14;
      const ext = ev.side > 0 ? Math.min(...fut.slice(i - 23, i + 1).map((b) => b.l)) : Math.max(...fut.slice(i - 23, i + 1).map((b) => b.h));
      const stop = ext - ev.side * 0.25 * atrD;
      const risk = ev.side * (e - stop);
      let r: number | null = null;
      if (risk > 0 && risk / e < 0.25) {
        let exit = fut[i + 72]!.c;
        for (let j = i + 1; j <= i + 72; j++) if (ev.side > 0 ? fut[j]!.l <= stop : fut[j]!.h >= stop) { exit = stop; break; }
        r = (ev.side * (exit - e) - FEE * e) / risk;
      }
      const sm = sma200(i);
      const regime = Number.isFinite(sm) ? (fut[i]!.c >= sm ? "above" : "below") : null;
      // The same 72h hold entered 4 hours late (the scan runs every 2 to 4 hours).
      const lag4 = ev.side * (fut[i + 4 + 72]!.c / fut[i + 5]!.o - 1);
      rows.push({ ...ev, ret, mfe, mae, r, year: new Date(ev.t).getUTCFullYear(), regime, lag4 });
    }
    console.log(`${coin}: ${fut.length} hours from ${new Date(fut[0]!.t).toISOString().slice(0, 10)}, ${oi.length} OI points, ${fund.length} settlements, ${rows.filter((x) => x.coin === coin).length} events`);
  }

  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
  const sdv = (xs: number[]) => { const m = mean(xs); return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, xs.length - 1)); };
  const q = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))]! : NaN; };
  const rd = (x: number, d = 4) => (Number.isFinite(x) ? +x.toFixed(d) : null);

  function summarize(rs: Row[], group: string[]) {
    if (!rs.length) return null;
    const years = group.reduce((a, c) => a + (span[c] ?? 0), 0);
    const out: Record<string, unknown> = { n: rs.length, perYear: rd(rs.length / years, 1) };
    for (const h of HZ) {
      const xs = rs.map((x) => x.ret[h]!);
      // Baseline for the same coins and sides: the mean signed return of every hour, weighted as the events are.
      const b = rs.map((x) => x.side * mean(base[x.coin]![h]!.up));
      const bHit = rs.map((x) => { const u = base[x.coin]![h]!.up; return x.side > 0 ? u.filter((y) => y > 0).length / u.length : u.filter((y) => y < 0).length / u.length; });
      const ex = xs.map((x, k) => x - b[k]!);
      out[`${h}h`] = { mean: rd(mean(xs)), median: rd(q(xs, 0.5)), hit: rd(xs.filter((x) => x > 0).length / xs.length, 2), baseMean: rd(mean(b)), baseHit: rd(mean(bHit), 2), excess: rd(mean(ex)), t: rd(mean(ex) / (sdv(ex) / Math.sqrt(ex.length)), 2) };
    }
    const mfe = rs.map((x) => x.mfe), mae = rs.map((x) => x.mae);
    out.excursion72h = { mfeMedian: rd(q(mfe, 0.5)), mfeP90: rd(q(mfe, 0.9)), maeMedian: rd(q(mae, 0.5)), maeP10: rd(q(mae, 0.1)), ran3xFor: rd(rs.filter((x) => x.mfe >= 3 * Math.abs(x.mae)).length / rs.length, 2) };
    const r = rs.map((x) => x.r).filter((x): x is number => x != null);
    out.trade = { n: r.length, meanR: rd(mean(r), 2), hit: rd(r.filter((x) => x > 0).length / r.length, 2), p90R: rd(q(r, 0.9), 2), t: rd(mean(r) / (sdv(r) / Math.sqrt(r.length)), 2) };
    return out;
  }

  const types = [...new Set(rows.map((x) => x.type))].sort();
  const res: Record<string, unknown> = {};
  for (const type of types) {
    const core = rows.filter((x) => x.type === type && CORE.includes(x.coin));
    const check = rows.filter((x) => x.type === type && CHECK.includes(x.coin));
    const byCoin: Record<string, unknown> = {};
    for (const c of coins) { const s = summarize(rows.filter((x) => x.type === type && x.coin === c), [c]); if (s) byCoin[c] = { n: s.n, "72h": (s["72h"] as { mean: number }).mean, excess72h: (s["72h"] as { excess: number }).excess, meanR: (s.trade as { meanR: number }).meanR }; }
    const byYear: Record<string, unknown> = {};
    for (const y of [...new Set(core.map((x) => x.year))].sort()) {
      const ys = core.filter((x) => x.year === y);
      byYear[y] = { n: ys.length, excess72h: rd(mean(ys.map((x) => x.ret[72]! - x.side * mean(base[x.coin]![72]!.up)))), meanR: rd(mean(ys.map((x) => x.r).filter((v): v is number => v != null)), 2) };
    }
    const byRegime: Record<string, unknown> = {};
    for (const set of [["core", core], ["check", check]] as const)
      for (const g of ["above", "below"] as const) {
        const gs = set[1].filter((x) => x.regime === g);
        if (!gs.length) continue;
        const ex = gs.map((x) => x.ret[72]! - x.side * mean(base[x.coin]![72]!.up));
        const rr = gs.map((x) => x.r).filter((v): v is number => v != null);
        byRegime[`${set[0]}_${g}_200d`] = { n: gs.length, excess72h: rd(mean(ex)), t: rd(mean(ex) / (sdv(ex) / Math.sqrt(ex.length)), 2), hit72h: rd(gs.filter((x) => x.ret[72]! > 0).length / gs.length, 2), meanR: rd(mean(rr), 2) };
      }
    const lagEx = core.map((x) => x.lag4 - x.side * mean(base[x.coin]![72]!.up));
    const lagExC = check.map((x) => x.lag4 - x.side * mean(base[x.coin]![72]!.up));
    const lag4h = { coreExcess72h: rd(mean(lagEx)), coreT: rd(mean(lagEx) / (sdv(lagEx) / Math.sqrt(lagEx.length)), 2), checkExcess72h: rd(mean(lagExC)), checkT: rd(mean(lagExC) / (sdv(lagExC) / Math.sqrt(lagExC.length)), 2) };
    res[type] = { core: summarize(core, CORE), check: summarize(check, CHECK), byCoin, byYear, byRegime, lag4h };
  }
  const ranking = types.map((type) => {
    const c = (res[type] as { core: Record<string, any> | null }).core;
    return c ? { type, n: c.n, perYear: c.perYear, excess72h: c["72h"].excess, t72h: c["72h"].t, hit72h: c["72h"].hit, mfeP90: c.excursion72h.mfeP90, ran3xFor: c.excursion72h.ran3xFor, meanR: c.trade.meanR } : null;
  }).filter(Boolean).sort((a, b) => (b!.t72h ?? -99) - (a!.t72h ?? -99));

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "events.json"), JSON.stringify({ generated: new Date().toISOString(), core: CORE, check: CHECK, spanYears: span, ranking, types: res }, null, 2));
  writeFileSync(join(outDir, "events.csv"), ["type,coin,t,side,r24,r72,r168,mfe,mae,R", ...rows.map((x) => [x.type, x.coin, new Date(x.t).toISOString(), x.side, x.ret[24]!.toFixed(4), x.ret[72]!.toFixed(4), x.ret[168]!.toFixed(4), x.mfe.toFixed(4), x.mae.toFixed(4), x.r?.toFixed(3) ?? ""].join(","))].join("\n"));
  console.log(JSON.stringify(ranking, null, 1));
}

if (import.meta.main) run(process.argv[2] ?? "data", process.argv[3] ?? "out");
