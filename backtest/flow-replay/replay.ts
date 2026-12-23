// Flow replay on Binance public data (fetch.sh): BTC, ETH, SOL perps, 15m bars with volume, 5m open interest and
// funding settlements, Jan 2024 to the last full month. Four questions, each against a control:
//
//   1. trend setups   the engine's own balance_breakout (4h, 1D) and trend_pullback (src/auction.ts, src/setups.ts),
//                     read every 4h on the last 45 days of hourly bars, as the scan does. Each idea is traded two
//                     ways on the 15m bars that follow: at the next open (market) and as a limit at its zone, filled
//                     only if price comes back within 24h (ladder). Stop or target, whichever 15m bar touches first;
//                     both in one bar counts as the stop. Horizon 7 days (4h), 20 days (1D), 10 days (pullback), then
//                     out at the close. 0.12% round trip. Control: the same side, stop and target distances (percent)
//                     from 20 random 4h closes of the same coin.
//   2. flow checks    for each breakout: spot share of volume vs its 24h share, OI percentile of 30 days, OI change in
//                     the 4h before, taker buy share of the breaking 4h, funding percentile of 180 days. Results split
//                     by each check.
//   3. auction rules  with real volume: UTC daily profiles from 15m bars. 80% rule (opens outside yesterday's value,
//                     two 30m closes inside: far edge vs the same distance the other way, before the day ends), and
//                     the naked POC (untouched yesterday's POC: touched within 1 and 5 days vs a mirror level).
//   4. flow states    funding settlement in its bottom 10% of 180 days on an up day vs a down day: 24h return. A 24h
//                     OI drop of 8% or more with price down: from the close of the hour after, 72h return. Baseline:
//                     every settlement or every hour.
//
// Usage: bun run backtest/flow-replay/replay.ts <data-dir> <out-dir>
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { auctionRead, profile } from "../../src/auction.ts";
import { DEFAULT_CONFIG } from "../../src/config.ts";
import { trendIdeas } from "../../src/setups.ts";
import { detectSignals } from "../../src/signals.ts";
import { atr } from "../../src/stats.ts";
import type { Bar, Features, Idea } from "../../src/types.ts";

const M15 = 15 * 60_000;
const H = 3_600_000;
const DAY = 24 * H;
const FEE = 0.0012;
const HISTORY = 45 * 24;
const HORIZON: Record<string, number> = { "4h": 7 * DAY, "1D": 20 * DAY, "1D trend, 4h entry": 10 * DAY };
const COINS = ["BTC", "ETH", "SOL"];

type K = { t: number; o: number; h: number; l: number; c: number; v: number; qv: number; tbq: number };

const ms = (t: number) => (t > 1e14 ? Math.floor(t / 1000) : t);
function readCsvDir(dir: string): string[][] {
  if (!existsSync(dir)) return [];
  const rows: string[][] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".csv")).sort()) {
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      const r = line.trim().split(",");
      if (r.length > 2 && /^\d/.test(r[0]!)) rows.push(r);
    }
  }
  return rows;
}
function klines(dir: string): K[] {
  const m = new Map<number, K>();
  for (const r of readCsvDir(dir)) {
    const t = ms(+r[0]!);
    m.set(t, { t, o: +r[1]!, h: +r[2]!, l: +r[3]!, c: +r[4]!, v: +r[5]!, qv: +r[7]!, tbq: +r[10]! });
  }
  return [...m.values()].sort((a, b) => a.t - b.t);
}
function metrics(dir: string): Array<{ t: number; oi: number }> {
  const out: Array<{ t: number; oi: number }> = [];
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".csv")).sort()) {
    for (const line of readFileSync(join(dir, f), "utf8").split("\n").slice(1)) {
      const r = line.split(",");
      if (r.length < 4) continue;
      const t = Date.parse(r[0]!.replace(" ", "T") + "Z");
      if (Number.isFinite(t) && +r[2]! > 0) out.push({ t, oi: +r[2]! });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}
function funding(dir: string): Array<{ t: number; rate: number }> {
  return readCsvDir(dir).map((r) => ({ t: ms(+r[0]!), rate: +r[2]! })).filter((x) => Number.isFinite(x.rate)).sort((a, b) => a.t - b.t);
}
function toHourly(k: K[]): Bar[] {
  const out: Bar[] = [];
  let cur: K[] = [];
  const flush = () => {
    if (cur.length === 4) out.push({ t: cur[0]!.t, o: cur[0]!.o, h: Math.max(...cur.map((x) => x.h)), l: Math.min(...cur.map((x) => x.l)), c: cur[3]!.c, v: cur.reduce((s, x) => s + x.v, 0) });
    cur = [];
  };
  for (const x of k) {
    if (cur.length && Math.floor(x.t / H) !== Math.floor(cur[0]!.t / H)) flush();
    cur.push(x);
  }
  flush();
  return out;
}

const lowerBound = <T extends { t: number }>(a: T[], t: number) => {
  let lo = 0, hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m]!.t < t) lo = m + 1; else hi = m; }
  return lo;
};
const pctRank = (xs: number[], x: number) => (xs.length ? xs.filter((y) => y < x).length / xs.length : NaN);

function feats(window: Bar[], now: number): Features {
  const mark = window.at(-1)!.c;
  return {
    mark, ret4hPct: null, ret24hPct: null, ret4hZ: null, ret24hZ: null, rangeZ: null, range72h: null,
    hi24h: Math.max(...window.slice(-24).map((b) => b.h)), lo24h: Math.min(...window.slice(-24).map((b) => b.l)),
    atr1h: atr(window, 14), fundingApr: 0, fundingZ: null, fundingSpreadApr: null, fundingSpreadZ: null, oiChg4h: null, oiChg24h: null,
    oiChg4hZ: null, oiChg24hZ: null, oiSource: null, regime: null, dayVolumeUsd: 0, oiUsd: 0, auction: auctionRead(window, mark, now),
  };
}

type Outcome = { r: number; pct: number; filled: boolean; exitT: number };

/** Trade from `from` on 15m bars: entry at the next open (market) or a limit at `zone` filled within 24h (ladder). */
function trade(k: K[], from: number, side: "long" | "short", stop: number, target: number, horizon: number, zone: number | null): Outcome {
  let i = lowerBound(k, from);
  if (i >= k.length) return { r: 0, pct: 0, filled: false, exitT: from };
  const long = side === "long";
  let entry: number | null = zone == null ? k[i]!.o : null;
  if (zone != null) {
    for (; i < k.length && k[i]!.t < from + DAY; i++) {
      const b = k[i]!;
      if (long ? b.h >= target : b.l <= target) return { r: 0, pct: 0, filled: false, exitT: b.t };
      if (long ? b.l <= stop : b.h >= stop) return { r: 0, pct: 0, filled: false, exitT: b.t };
      if (long ? b.l <= zone : b.h >= zone) { entry = long ? (b.o <= zone ? b.o : zone) : b.o >= zone ? b.o : zone; break; }
    }
    if (entry == null) return { r: 0, pct: 0, filled: false, exitT: from + DAY };
  }
  const risk = Math.abs(entry! - stop);
  if (!(risk > 0) || (long ? target <= entry! : target >= entry!) || (long ? stop >= entry! : stop <= entry!)) return { r: 0, pct: 0, filled: false, exitT: from };
  const startT = k[i]!.t;
  let exit = k[Math.min(k.length - 1, i)]!.c;
  let exitT = startT;
  // The fill bar itself can stop out: check from the fill bar for the stop, from the next for the target.
  for (let j = i; j < k.length && k[j]!.t < startT + horizon; j++) {
    const b = k[j]!;
    exitT = b.t;
    if (long ? b.l <= stop : b.h >= stop) { exit = stop; break; }
    if (j > i && (long ? b.h >= target : b.l <= target)) { exit = target; break; }
    exit = b.c;
  }
  const raw = long ? exit - entry! : entry! - exit;
  const pct = raw / entry! - FEE;
  return { r: (raw - FEE * entry!) / risk, pct, filled: true, exitT };
}

type Row = { coin: string; setup: string; tf: string; side: string; t: number; mode: string; r: number; pct: number; checks?: Record<string, boolean | null>; control?: number };

function stats(xs: number[]) {
  const n = xs.length;
  if (!n) return { n: 0 };
  const mean = xs.reduce((s, x) => s + x, 0) / n;
  const sd = Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, n - 1));
  const sorted = [...xs].sort((a, b) => a - b);
  return { n, win: +(xs.filter((x) => x > 0).length / n).toFixed(3), meanR: +mean.toFixed(3), medianR: +sorted[Math.floor(n / 2)]!.toFixed(3), t: +(mean / (sd / Math.sqrt(n) || 1)).toFixed(2), sumR: +xs.reduce((s, x) => s + x, 0).toFixed(1) };
}

function rng(seed: number) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

function run(dataDir: string, outDir: string) {
  mkdirSync(outDir, { recursive: true });
  const rows: Row[] = [];
  const auction: Record<string, unknown> = {};
  const states: Record<string, unknown> = {};
  const coverage: Record<string, unknown> = {};
  const rand = rng(7);

  for (const coin of COINS) {
    const sym = `${coin}USDT`;
    const fut = klines(join(dataDir, "fut15", sym));
    const spot = klines(join(dataDir, "spot15", sym));
    const oi = metrics(join(dataDir, "metrics", sym));
    const fund = funding(join(dataDir, "funding", sym));
    const hourly = toHourly(fut);
    coverage[coin] = { fut15: fut.length, spot15: spot.length, oi5m: oi.length, funding: fund.length, from: fut[0] && new Date(fut[0].t).toISOString(), to: fut.at(-1) && new Date(fut.at(-1)!.t).toISOString() };
    if (hourly.length < HISTORY + 48) continue;
    const spotQv = new Map(spot.map((s) => [s.t, s.qv]));
    const oiAt = (t: number) => { const i = lowerBound(oi, t + 1) - 1; return i >= 0 && t - oi[i]!.t < 2 * H ? oi[i]!.oi : null; };

    // ---- 1 and 2: trend setups
    const open = new Map<string, number>();
    for (let i = HISTORY; i < hourly.length; i++) {
      const now = hourly[i]!.t + H;
      if (now % (4 * H) !== 0) continue;
      const win = hourly.slice(i + 1 - HISTORY, i + 1);
      const f = feats(win, now);
      const ideas: Idea[] = trendIdeas(coin, f, detectSignals(f, DEFAULT_CONFIG, null));
      for (const idea of ideas) {
        const key = `${idea.setup}:${idea.tf}`;
        if ((open.get(key) ?? 0) > now) continue;
        const hz = HORIZON[idea.tf ?? "4h"] ?? 7 * DAY;
        // Flow checks, read only from data stamped before `now`.
        let checks: Row["checks"] | undefined;
        if (idea.setup === "balance_breakout") {
          const k0 = lowerBound(fut, now - 30 * H);
          const recent = fut.slice(k0, lowerBound(fut, now));
          const sumQ = (a: K[], from: number, to: number, spotSide: boolean) => a.filter((x) => x.t >= from && x.t < to).reduce((s, x) => s + (spotSide ? spotQv.get(x.t) ?? 0 : x.qv), 0);
          const sp6 = sumQ(recent, now - 6 * H, now, true), pp6 = sumQ(recent, now - 6 * H, now, false);
          const sp24 = sumQ(recent, now - 30 * H, now - 6 * H, true), pp24 = sumQ(recent, now - 30 * H, now - 6 * H, false);
          const share6 = sp6 + pp6 > 0 ? sp6 / (sp6 + pp6) : null;
          const share24 = sp24 + pp24 > 0 ? sp24 / (sp24 + pp24) : null;
          const oiNow = oiAt(now), oi4 = oiAt(now - 4 * H);
          const hist: number[] = [];
          for (let t = now - 30 * DAY; t < now; t += H) { const v = oiAt(t); if (v != null) hist.push(v); }
          const brk = recent.filter((x) => x.t >= now - 4 * H);
          const tq = brk.reduce((s, x) => s + x.tbq, 0), q = brk.reduce((s, x) => s + x.qv, 0);
          const fi = lowerBound(fund, now) - 1;
          const fhist = fund.filter((x) => x.t < now && x.t >= now - 180 * DAY).map((x) => x.rate);
          const long = idea.side === "long";
          const taker = q > 0 ? tq / q : null;
          checks = {
            spotLed: share6 != null && share24 != null && share24 > 0 ? share6 >= 1.2 * share24 : null,
            oiLow40: oiNow != null && hist.length > 200 ? pctRank(hist, oiNow) <= 0.4 : null,
            oiSpike5: oiNow != null && oi4 != null ? oiNow / oi4 - 1 >= 0.05 : null,
            takerWith: taker == null ? null : long ? taker >= 0.55 : taker <= 0.45,
            fundingHot: fi >= 0 && fhist.length > 100 ? (long ? pctRank(fhist, fund[fi]!.rate) >= 0.8 : pctRank(fhist, fund[fi]!.rate) <= 0.2) : null,
          };
        }
        const stopPct = Math.abs(idea.stop / idea.entry - 1), tgtPct = Math.abs(idea.target / idea.entry - 1);
        const ctl: number[] = [];
        for (let c = 0; c < 20; c++) {
          const j = HISTORY + Math.floor(rand() * (hourly.length - HISTORY - 1));
          const t0 = Math.floor((hourly[j]!.t + H) / (4 * H)) * 4 * H;
          const px = hourly[lowerBound(hourly, t0) - 1]?.c;
          if (!px) continue;
          const long = idea.side === "long";
          const o = trade(fut, t0, idea.side, long ? px * (1 - stopPct) : px * (1 + stopPct), long ? px * (1 + tgtPct) : px * (1 - tgtPct), hz, null);
          if (o.filled) ctl.push(o.r);
        }
        const control = ctl.length ? ctl.reduce((s, x) => s + x, 0) / ctl.length : undefined;
        let lastExit = now;
        for (const mode of ["market", "ladder"] as const) {
          const o = trade(fut, now, idea.side, idea.stop, idea.target, hz, mode === "ladder" ? idea.zone ?? null : null);
          if (!o.filled) continue;
          lastExit = Math.max(lastExit, o.exitT);
          rows.push({ coin, setup: idea.setup, tf: idea.tf ?? "", side: idea.side, t: now, mode, r: o.r, pct: o.pct, ...(checks ? { checks } : {}), ...(control != null ? { control } : {}) });
        }
        open.set(key, lastExit);
      }
    }

    // ---- 3: auction rules on daily volume profiles
    const byDay = new Map<number, K[]>();
    for (const x of fut) { const d = Math.floor(x.t / DAY) * DAY; if (!byDay.has(d)) byDay.set(d, []); byDay.get(d)!.push(x); }
    const dayKeys = [...byDay.keys()].sort((a, b) => a - b).filter((d) => byDay.get(d)!.length === 96);
    let r80 = 0, r80far = 0, r80mirror = 0, np = 0, np1 = 0, np5 = 0, nm1 = 0, nm5 = 0;
    const touch = (bars: K[], lvl: number) => bars.findIndex((b) => b.l <= lvl && lvl <= b.h);
    for (let d = 1; d < dayKeys.length; d++) {
      if (dayKeys[d]! - dayKeys[d - 1]! !== DAY) continue;
      const prev = byDay.get(dayKeys[d - 1]!)!, today = byDay.get(dayKeys[d]!)!;
      const va = profile(prev);
      if (!va) continue;
      const open0 = today[0]!.o;
      if (open0 > va.vah || open0 < va.val) {
        const above = open0 > va.vah;
        for (let k = 3; k < today.length; k += 2) {
          const c1 = today[k - 2]!.c, c2 = today[k]!.c;
          if (c1 >= va.val && c1 <= va.vah && c2 >= va.val && c2 <= va.vah) {
            const far = above ? va.val : va.vah;
            const dist = Math.abs(c2 - far);
            const mirror = above ? c2 + dist : c2 - dist;
            const rest = today.slice(k + 1);
            const a = touch(rest, far), b = touch(rest, mirror);
            r80++;
            if (a >= 0 && (b < 0 || a <= b)) r80far++;
            if (b >= 0 && (a < 0 || b < a)) r80mirror++;
            break;
          }
        }
      }
      if (touch(today, va.poc) < 0) {
        np++;
        const close = today.at(-1)!.c;
        const mirror = close + (close - va.poc);
        const next1 = byDay.get(dayKeys[d]! + DAY) ?? [];
        const next5 = [1, 2, 3, 4, 5].flatMap((x) => byDay.get(dayKeys[d]! + x * DAY) ?? []);
        if (touch(next1, va.poc) >= 0) np1++;
        if (touch(next5, va.poc) >= 0) np5++;
        if (touch(next1, mirror) >= 0) nm1++;
        if (touch(next5, mirror) >= 0) nm5++;
      }
    }
    auction[coin] = {
      rule80: { setups: r80, farFirst: +(r80far / Math.max(1, r80)).toFixed(3), mirrorFirst: +(r80mirror / Math.max(1, r80)).toFixed(3) },
      nakedPoc: { cases: np, poc1d: +(np1 / Math.max(1, np)).toFixed(3), mirror1d: +(nm1 / Math.max(1, np)).toFixed(3), poc5d: +(np5 / Math.max(1, np)).toFixed(3), mirror5d: +(nm5 / Math.max(1, np)).toFixed(3) },
    };

    // ---- 4: flow states
    const closeAt = (t: number) => { const i = lowerBound(hourly, t) - 1; return i >= 0 ? hourly[i]!.c : null; };
    const fwd = (t: number, h: number) => { const a = closeAt(t), b = closeAt(t + h); return a && b ? b / a - 1 : null; };
    const negUp: number[] = [], negDown: number[] = [], allF: number[] = [];
    for (const x of fund) {
      const hist = fund.filter((y) => y.t < x.t && y.t >= x.t - 180 * DAY).map((y) => y.rate);
      const r = fwd(x.t, DAY);
      if (r == null) continue;
      allF.push(r);
      if (hist.length < 300 || pctRank(hist, x.rate) > 0.1) continue;
      const d = fwd(x.t - DAY, DAY);
      if (d == null) continue;
      (d > 0 ? negUp : negDown).push(r);
    }
    const flush: number[] = [], allH: number[] = [];
    let until = 0;
    for (let i = 24; i < hourly.length - 73; i++) {
      const t = hourly[i]!.t + H;
      const r72 = fwd(t + H, 72 * H);
      if (r72 == null) continue;
      allH.push(r72);
      if (t < until) continue;
      const o1 = oiAt(t), o0 = oiAt(t - DAY), p1 = closeAt(t), p0 = closeAt(t - DAY);
      if (o1 && o0 && p1 && p0 && o1 / o0 - 1 <= -0.08 && p1 < p0) { flush.push(r72); until = t + 72 * H; }
    }
    const s = (xs: number[]) => ({ n: xs.length, meanPct: +(100 * xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length)).toFixed(2), up: +(xs.filter((x) => x > 0).length / Math.max(1, xs.length)).toFixed(3) });
    states[coin] = { negFundingUpDay_24h: s(negUp), negFundingDownDay_24h: s(negDown), allSettlements_24h: s(allF), oiFlush8_72h: s(flush), allHours_72h: s(allH) };
  }

  // ---- summary
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    for (const k of [`${r.setup} ${r.tf} ${r.mode}`, `${r.setup} ${r.tf} ${r.mode} ${r.side}`, `${r.setup} ${r.tf} ${r.mode} ${r.coin}`]) {
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(r);
    }
  }
  const setupStats = Object.fromEntries([...groups].sort().map(([k, rs]) => {
    const ctl = rs.map((r) => r.control).filter((x): x is number => x != null);
    return [k, { ...stats(rs.map((r) => r.r)), meanPct: +(100 * rs.reduce((s, r) => s + r.pct, 0) / rs.length).toFixed(2), controlMeanR: ctl.length ? +(ctl.reduce((s, x) => s + x, 0) / ctl.length).toFixed(3) : null }];
  }));
  const checkStats: Record<string, unknown> = {};
  for (const mode of ["market", "ladder"]) {
    const brk = rows.filter((r) => r.setup === "balance_breakout" && r.mode === mode && r.checks);
    for (const c of ["spotLed", "oiLow40", "oiSpike5", "takerWith", "fundingHot"]) {
      checkStats[`${mode} ${c}=yes`] = stats(brk.filter((r) => r.checks![c] === true).map((r) => r.r));
      checkStats[`${mode} ${c}=no`] = stats(brk.filter((r) => r.checks![c] === false).map((r) => r.r));
    }
  }
  const out = { generatedAt: new Date().toISOString(), coverage, setups: setupStats, breakoutChecks: checkStats, auction, flowStates: states, params: { fee: FEE, history: "45 days hourly", horizons: HORIZON, controls: "20 random 4h closes per idea, same side and stop/target %" } };
  writeFileSync(join(outDir, "results.json"), JSON.stringify(out, null, 2));
  writeFileSync(join(outDir, "trades.csv"), ["coin,setup,tf,side,t,mode,r,pct,control,spotLed,oiLow40,oiSpike5,takerWith,fundingHot", ...rows.map((r) => [r.coin, r.setup, `"${r.tf}"`, r.side, new Date(r.t).toISOString(), r.mode, r.r.toFixed(3), r.pct.toFixed(4), r.control?.toFixed(3) ?? "", ...["spotLed", "oiLow40", "oiSpike5", "takerWith", "fundingHot"].map((c) => String(r.checks?.[c] ?? ""))].join(","))].join("\n"));
  console.log(JSON.stringify(out, null, 1));
}

run(process.argv[2] ?? "data", process.argv[3] ?? "out");
