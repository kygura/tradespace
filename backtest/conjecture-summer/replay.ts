// The past summer (BTC, Jun 5 to Sep 22, 2026), hour by hour, through the live code: the same catalogue, judge, upkeep and
// trailed stop as the desk (src/desk/conjecture.ts). Run: bun backtest/conjecture-summer/replay.ts
//
// This checks the mechanics, not a strategy. What stands in for the model is a fixed rule with fixed opinions (VIEWS below),
// which live only in this file: at each hour with no conjecture of that timeframe live, take the side opposite the crowd, the
// first fact whose 7-day reading is unusual and which VIEWS reads for that side, the nearest on-chain level as the zone, the
// nearest level past the entry that clears the stop rules as the kill, and the nearest level ahead of price as the
// confirmation, with open interest down 1% over 4 hours as the flow. No take-profit.
//   B  entry at_level         A  entry on_confirmation
import { gunzipSync } from "node:zlib";
import { btcHistory, etfSeries, readSeries, UNUSUAL, type ChainHistory, type DayPoint } from "../../src/chain/history.ts";
import type { ChainDoc } from "../../src/chain/index.ts";
import type { Points } from "../../src/chain/sources.ts";
import { buildCatalog, ConjectureSchema, judge, restingUpkeep, roundStep, trailedStop, weekBars, type Catalog, type ConjectureTf } from "../../src/desk/conjecture.ts";
import { resample } from "../../src/levels.ts";
import type { Side } from "../../src/desk/types.ts";
import type { Bar } from "../../src/types.ts";
import { flowAt } from "../../test/fixtures/flow.ts";

const H = 3_600_000, D = 24 * H, FEE = 0.0014;
type Pt = [number, number];
const X = JSON.parse(gunzipSync(await Bun.file(new URL("./inputs.json.gz", import.meta.url)).arrayBuffer()).toString()) as {
  bars: number[][]; hours: Array<[number, number, "long" | "short" | "none", number | null]>; funding: Pt[]; chain: Record<string, Pt[]>; ex: Pt[]; etf: Pt[];
};
const bars: Bar[] = X.bars.map(([t, o, h, l, c, v]) => ({ t: t!, o: o!, h: h!, l: l!, c: c!, v: v! }));
const iso = (t: number) => new Date(t).toISOString();
const r2 = (x: number) => Math.round(x * 100) / 100;
/** The year of readings as it stood at `now`: a day's on-chain figure is usable 30 hours after that day opened, an ETF session 36. */
function historyAt(now: number): ChainHistory {
  const upTo = (s: Pt[], lagH: number) => s.filter(([t]) => t + lagH * H <= now && t > now - 420 * D);
  const days = (s: Pt[]): DayPoint[] => s.map(([t, v]) => [Math.floor(t / D), v]);
  const bv = btcHistory(Object.fromEntries(Object.entries(X.chain).map(([k, s]) => [k, upTo(s, 30).map(([t, v]) => ({ t, v }))])) as Record<string, Points>);
  const ex = { id: "exchange_net", label: "net flow into exchanges", kind: "flow" as const, unit: "BTC", source: "exchange flows", venue: "coinmetrics", points: days(upTo(X.ex, 30)) };
  return { v: 1, at: iso(now), errors: [], coins: { BTC: { levels: bv.levels, facts: [...bv.facts, ex, etfSeries(days(upTo(X.etf, 36)), "etf-flow-btc", "bitcoin-data", "BTC")] } } };
}
const doc = null as ChainDoc | null; // the levels all come from the history here: there is no second source to compare
const cats: Catalog[] = X.hours.map(([now, mark, side]) => {
  const i = bars.findIndex((b) => b.t >= now);
  return buildCatalog({ coin: "BTC", now, mark, bars1h: bars.slice(Math.max(0, i - 24 * 120), i < 0 ? undefined : i), chain: doc, history: historyAt(now), forced: flowAt("BTC", now, { crowd: side }), events: [] });
});

/** The stand-in's opinions: [fact, reading, side]. The first that is unusual and on the side wins. */
const VIEWS: Array<[string, "high" | "low", Side]> = [
  ["realized_loss", "high", "long"], ["realized_profit", "high", "short"], ["exchange_net", "low", "long"], ["exchange_net", "high", "short"],
  ["etf_flow", "high", "long"], ["etf_flow", "low", "short"], ["lth_supply", "high", "long"], ["lth_supply", "low", "short"],
];
const HORIZON: Record<string, number> = { "1d": 14 * 24, "1w": 28 * 24 };
function propose(c: Catalog, tf: ConjectureTf, plan: "A" | "B"): { side: Side; j: Extract<ReturnType<typeof judge>, { ok: true }> } | string {
  const crowd = c.forced!.trappedSide;
  if (crowd === "none") return "no crowded side";
  const side: Side = crowd === "long" ? "short" : "long", long = side === "long", s = long ? 1 : -1;
  const v = VIEWS.find(([id, reading, sd]) => {
    const f = c.facts.find((x) => x.id === id), x = f && sd === side ? readSeries(f, 7, HORIZON[tf]!, c.at) : null;
    return !!x && !("error" in x) && (reading === "high" ? x.rank >= 1 - UNUSUAL : x.rank <= UNUSUAL);
  });
  if (!v) return "no unusual reading on this side";
  const step = roundStep(c.mark), rounds = Array.from({ length: 41 }, (_, i) => (Math.round(c.mark / step) - 20 + i) * step).map((px) => ({ id: `round:${px}`, px }));
  const lv = [...c.levels.filter((l) => !l.id.startsWith("round")), ...rounds];
  const near = (from: number, dir: number) => lv.filter((l) => dir * (l.px - from) > 0).sort((p, q) => Math.abs(p.px - from) - Math.abs(q.px - from));
  const conf = near(c.mark, s)[0]!;
  let last = "no on-chain level on that side";
  for (const z of near(c.mark, -s).filter((l) => l.id.startsWith("chain:"))) for (const k of near(plan === "B" ? z.px : conf.px, -s)) {
    const x = ConjectureSchema.parse({
      thesis_id: "replay", coin: "BTC", side, timeframe: tf, horizon_h: HORIZON[tf], entry: plan === "B" ? "at_level" : "on_confirmation", crowd: { stance: "against", why: "stand-in rule for the model" }, not_priced_in: { fact: v[0], window_d: 7, reading: v[1], why: "stand-in rule for the model" },
      zone: { level: z.id }, confirm: { level: { kind: "price_vs_level", at: conf.id, op: long ? ">" : "<" }, flow: { kind: "oi_change", window_h: 4, op: "<=", pct: -1, price_dir: long ? "up" : "down" } }, kill: { at: k.id },
    });
    const j = judge(x, c);
    if (j.ok) return { side, j };
    last = j.refusals.some((y) => y.startsWith("zone")) ? "no on-chain level in reach" : "no kill that fits the chart's noise and the horizon";
  }
  return last;
}

interface Trade { plan: "A" | "B"; tf: ConjectureTf; side: Side; written: string; mark: number; crowd: string; fact: string; zone: string; confirm: string; kill: string; entry: number; stop: number; moves: number; end: string; filled?: string; out?: string; exit?: number; confirmedFirst?: boolean; confirmedAfter?: string; peakR?: number; worstR?: number; grossR?: number; R?: number }
function run(plan: "A" | "B", tf: ConjectureTf): { trades: Trade[]; none: Record<string, number> } {
  const trades: Trade[] = [], none: Record<string, number> = {};
  const n = X.hours.length;
  for (let i = 0; i < n - 1; ) {
    const p = propose(cats[i]!, tf, plan);
    if (typeof p === "string") { none[p] = (none[p] ?? 0) + 1; i++; continue; }
    const { side, j } = p, c = j.conjecture, long = side === "long", s = long ? 1 : -1;
    const T: Trade = { plan, tf, side, written: iso(X.hours[i]![0]).slice(0, 16), mark: X.hours[i]![1], crowd: c.pricedIn.crowd, fact: c.fact.kind === "series" ? `${c.fact.id} 7d ${c.fact.value} ${c.fact.unit}, rank ${c.fact.rank} (${c.fact.asOf.slice(0, 10)})` : "", zone: `${c.zone.id} ${r2(c.zone.px)}`, confirm: `${c.confirm.levelId} ${r2(c.confirm.px)}`, kill: `${c.kill.id} ${r2(c.kill.px)}`, entry: r2(j.entry), stop: r2(j.stop), moves: 0, end: "expired" };
    trades.push(T);
    const meets = (k: number) => { const [, m, , oi] = X.hours[k]!; return k >= 4 && s * (m - c.confirm.px) > 0 && oi != null && oi <= -1 && s * (m - X.hours[k - 4]![1]) > 0; };
    let entry = j.entry, resting = plan === "B", unmet = !meets(i), k = i, fill = -1;
    for (k = i; k < n - 1; k++) {
      const now = X.hours[k]![0], bar = bars[bars.findIndex((b) => b.t === now)];
      if (now - X.hours[i]![0] >= j.expiresH * H) break;
      if (k > i || plan === "A") {
        const u = restingUpkeep(c, side, plan === "B" ? entry : X.hours[k]![1], cats[k]!);
        if (u.act === "cancel") { T.end = `cancelled: ${u.why}`; break; }
        if (u.act === "move") { entry = u.entry; T.moves++; c.zone = { ...c.zone, px: u.entry, asOf: u.zoneAsOf }; }
      }
      if (!resting) {
        if (s * (X.hours[k]![1] - j.stop) <= 0) { T.end = "the kill traded before it confirmed"; break; }
        if (!meets(k)) { unmet = true; continue; }
        if (!unmet) continue;
        entry = c.confirm.px;
        T.confirmedFirst = true;
        resting = true;
        continue; // the order rests from the next hour
      }
      if (bar && (long ? bar.l <= entry : bar.h >= entry)) { fill = k; break; }
    }
    T.entry = r2(entry);
    if (fill < 0) { i = Math.max(k, i + 1); continue; }
    const risk = Math.abs(entry - j.stop), at = X.hours[fill]![0];
    T.filled = iso(at).slice(0, 16);
    let stop = j.stop, peak = 0, worst = 0, px = 0, m = fill;
    T.end = "still open at the end of the data";
    for (m = fill; m < n; m++) {
      const now = X.hours[m]![0], bar = bars.find((b) => b.t === now);
      if (!T.confirmedAfter && meets(m)) T.confirmedAfter = iso(now).slice(0, 16);
      if (!bar) break;
      worst = Math.min(worst, (s * ((long ? bar.l : bar.h) - entry)) / risk);
      if (long ? bar.l <= stop : bar.h >= stop) { px = stop; T.end = stop === j.stop ? "kill" : "trailed stop"; break; }
      if (m > fill) peak = Math.max(peak, (s * ((long ? bar.h : bar.l) - entry)) / risk);
      const own = bars.filter((b) => b.t + H <= now + H && b.t > now - 200 * D), c1d = resample(own, D, now + H);
      const to = trailedStop(side, stop, at, tf === "1w" ? weekBars(c1d, now + H) : c1d, bar.c);
      if (to != null) stop = to;
    }
    const last = Math.min(m, n - 1);
    if (!px) px = X.hours[last]![1];
    const outAt = X.hours[last]![0];
    const fund = X.funding.filter(([t]) => t > at && t <= outAt).reduce((a, [, apr]) => a + apr / 100 / 24 / 365, 0);
    Object.assign(T, { out: iso(outAt).slice(0, 16), exit: r2(px), peakR: r2(peak), worstR: r2(Math.max(worst, -1)), grossR: r2((s * (px - entry)) / risk), R: r2((s * (px - entry) - (FEE + s * fund) * entry) / risk) });
    i = last + 1;
  }
  return { trades, none };
}

const out = (["1d", "1w"] as const).flatMap((tf) => (["B", "A"] as const).map((plan) => ({ plan, tf, ...run(plan, tf) })));
for (const o of out) {
  const f = o.trades.filter((t) => t.R != null);
  console.log(`\n${o.plan} ${o.tf}: ${o.trades.length} written, ${f.length} filled, ${f.filter((t) => t.R! > 0).length} positive, sum ${r2(f.reduce((a, t) => a + t.R!, 0))}R | hours without one: ${JSON.stringify(o.none)}`);
  for (const t of o.trades) console.log(JSON.stringify(t));
}
await Bun.write(new URL("./results.json", import.meta.url), `${JSON.stringify(out, null, 1)}\n`);
