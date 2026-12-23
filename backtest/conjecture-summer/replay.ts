// The past summer (BTC, Jun 5 to Sep 22, 2026), hour by hour, through the live code: the same catalogue, judge, upkeep and
// trailed stop as the desk (src/desk/conjecture.ts). Run: bun backtest/conjecture-summer/replay.ts
//
// What stands in for the model is a fixed rule, written before its results were read: at each hour with no conjecture of
// that timeframe live, take the side opposite the crowd, the first fact that speaks for it, the nearest on-chain level the
// order could rest at, the nearest level past it that clears the stop rules as the kill, and the nearest level ahead of price
// as the confirmation, with open interest down 1% over 4 hours as the flow. No take-profit.
//   B  the limit rests at the on-chain level at once (what the desk does).
//   A  the same conjecture waits for its confirmation, then rests at the level that confirmed.
import { gunzipSync } from "node:zlib";
import type { ChainDoc } from "../../src/chain/index.ts";
import { buildCatalog, ConjectureSchema, judge, restingUpkeep, roundStep, TF_RULES, trailedStop, weekBars, type Catalog, type ConjectureTf } from "../../src/desk/conjecture.ts";
import { resample } from "../../src/levels.ts";
import { src } from "../../src/provenance.ts";
import type { Bar, Side } from "../../src/types.ts";
import { flowAt } from "../../test/fixtures/flow.ts";

const H = 3_600_000, D = 24 * H, FEE = 0.0014;
type Pt = [number, number];
const X = JSON.parse(gunzipSync(await Bun.file(new URL("./inputs.json.gz", import.meta.url)).arrayBuffer()).toString()) as {
  bars: number[][]; hours: Array<[number, number, "long" | "short" | "none", number | null]>; funding: Pt[]; chain: Record<string, Pt[]>; ex: Pt[]; etf: Pt[];
};
const bars: Bar[] = X.bars.map(([t, o, h, l, c, v]) => ({ t: t!, o: o!, h: h!, l: l!, c: c!, v: v! }));
const iso = (t: number) => new Date(t).toISOString();
const r2 = (x: number) => Math.round(x * 100) / 100;
/** The newest point published by `now`: a day's figure is usable `lagH` hours after that day opened. */
const known = (s: Pt[], now: number, lagH: number) => s.findLast(([t]) => t + lagH * H <= now) ?? null;
const rd = (p: Pt | null, id: string, venue = "bitview") => (p ? { value: p[1], asOf: iso(p[0]), src: src(id, venue, p[0], p[1]) } : null);

function chainAt(now: number): ChainDoc {
  const c = (k: string) => rd(known(X.chain[k]!, now, 30), k);
  const ex = X.ex.filter(([t]) => t + 30 * H <= now).slice(-3), etf = X.etf.filter(([t, v]) => t + 36 * H <= now && v !== 0).slice(-5);
  const lv = (id: string, k: string) => ({ id, primary: c(k), second: null, diffPct: null });
  const more: Record<string, unknown> = {};
  for (const [id, k] of [["true_mean", "true_mean"], ["active", "active"], ["median", "median"], ["sth_p25", "sth_p25"]]) { const v = c(k!); if (v) more[id!] = v; }
  return {
    v: 1, at: iso(now), by: "replay", price: c("price_close"), signals: [], errors: [], more, eth: { realized: null, exNet3d: null },
    levels: [lv("realized", "realized_price"), lv("sth", "sth_realized_price"), lv("lth", "lth_realized_price"), lv("balanced", "balanced_price")],
    flows: { realizedLoss1w: c("realized_loss_sum_1w"), realizedCap: c("realized_cap"), exNet3d: ex.length === 3 ? rd([ex[2]![0], ex[0]![1] + ex[1]![1] + ex[2]![1]], "exchange flows", "coinmetrics") : null },
    etf: etf.length === 5 ? { BTC: rd([etf[4]![0], etf.reduce((s, p) => s + p[1], 0)], "etf", "farside") } : {},
  } as unknown as ChainDoc;
}
const cats: Catalog[] = X.hours.map(([now, mark, side]) => {
  const i = bars.findIndex((b) => b.t >= now);
  return buildCatalog({ coin: "BTC", now, mark, bars1h: bars.slice(Math.max(0, i - 24 * 120), i < 0 ? undefined : i), chain: chainAt(now), forced: flowAt("BTC", now, { crowd: side }), events: [] });
});

const BOUND: Record<string, [Side extends string ? string : never, number, string, number]> = {
  // long op, long bound, short op, short bound: the edges at which the fact starts to speak for a side
  etf_flow_7d: [">", 0, "<", 0], exchange_net_3d: ["<=", -10_000, ">=", 10_000], realized_loss_7d_pct: [">=", 1, ">=", 999], mark_vs_realized_pct: ["<=", 0.5, "<=", -999], mark_vs_sth_pct: ["<=", -999, "<=", -0.5],
};
function propose(c: Catalog, tf: ConjectureTf): { side: Side; j: Extract<ReturnType<typeof judge>, { ok: true }> } | string {
  const crowd = c.forced!.trappedSide;
  if (crowd === "none") return "no crowded side";
  const side: Side = crowd === "long" ? "short" : "long", long = side === "long", s = long ? 1 : -1;
  const f = c.facts.find((x) => x.leans === side && BOUND[x.id]);
  if (!f) return "no fact on this side";
  const b = BOUND[f.id]!;
  const step = roundStep(c.mark), rounds = Array.from({ length: 41 }, (_, i) => (Math.round(c.mark / step) - 20 + i) * step).map((px) => ({ id: `round:${px}`, px }));
  const lv = [...c.levels.filter((l) => !l.id.startsWith("round")), ...rounds];
  const near = (from: number, dir: number) => lv.filter((l) => dir * (l.px - from) > 0).sort((p, q) => Math.abs(p.px - from) - Math.abs(q.px - from));
  const zones = near(c.mark, -s).filter((l) => l.id.startsWith("chain:") && Math.abs(c.mark / l.px - 1) * 100 <= TF_RULES[tf].maxAwayPct);
  if (!zones.length) return "no on-chain level in reach";
  const conf = near(c.mark, s)[0]!;
  for (const z of zones) for (const k of near(z.px, -s)) {
    const x = ConjectureSchema.parse({
      thesis_id: "replay", coin: "BTC", side, timeframe: tf, not_priced_in: { fact: f.id, op: long ? b[0] : b[2], value: long ? b[1] : b[3], why: "stand-in rule for the model" },
      zone: { level: z.id, within_pct: 20 }, confirm: { level: { kind: "price_vs_level", at: conf.id, op: long ? ">" : "<" }, flow: { kind: "oi_change", window_h: 4, op: "<=", pct: -1, price_dir: long ? "up" : "down" } }, kill: { at: k.id },
    });
    const j = judge(x, c);
    if (j.ok) return { side, j };
  }
  return "no kill between 1 ATR and the stop cap";
}

interface Trade { plan: "A" | "B"; tf: ConjectureTf; side: Side; written: string; mark: number; crowd: string; fact: string; second?: string; zone: string; confirm: string; kill: string; entry: number; stop: number; moves: number; end: string; filled?: string; out?: string; exit?: number; confirmedFirst?: boolean; confirmedAfter?: string; peakR?: number; worstR?: number; grossR?: number; R?: number }
function run(plan: "A" | "B", tf: ConjectureTf): { trades: Trade[]; none: Record<string, number> } {
  const trades: Trade[] = [], none: Record<string, number> = {};
  const n = X.hours.length;
  for (let i = 0; i < n - 1; ) {
    const p = propose(cats[i]!, tf);
    if (typeof p === "string") { none[p] = (none[p] ?? 0) + 1; i++; continue; }
    const { side, j } = p, c = j.conjecture, long = side === "long", s = long ? 1 : -1;
    const T: Trade = { plan, tf, side, written: iso(X.hours[i]![0]).slice(0, 16), mark: X.hours[i]![1], crowd: c.pricedIn.crowd, fact: c.fact.kind === "series" ? `${c.fact.id} ${c.fact.value} (${c.fact.asOf.slice(0, 10)})` : "", ...(c.second ? { second: c.second.kind === "range_top" ? `range top ${r2(c.second.px)}` : `${c.second.id} ${c.second.value}` } : {}), zone: `${c.zone.id} ${r2(c.zone.px)}`, confirm: `${c.confirm.levelId} ${r2(c.confirm.px)}`, kill: `${c.kill.id} ${r2(c.kill.px)}`, entry: r2(j.entry), stop: r2(j.stop), moves: 0, end: "expired" };
    trades.push(T);
    const meets = (k: number) => { const [, m, , oi] = X.hours[k]!; return k >= 4 && s * (m - c.confirm.px) > 0 && oi != null && oi <= -1 && s * (m - X.hours[k - 4]![1]) > 0; };
    const early = plan === "B" && c.rest; // a short that leans on a second fact waits even in B
    let entry = j.entry, resting = early, unmet = !meets(i), k = i, fill = -1;
    for (k = i; k < n - 1; k++) {
      const now = X.hours[k]![0], bar = bars[bars.findIndex((b) => b.t === now)];
      if (now - X.hours[i]![0] >= j.expiresH * H) break;
      if (k > i || !early) {
        const u = restingUpkeep(early ? c : { ...c, rest: false }, side, early ? entry : resting ? entry : X.hours[k]![1], cats[k]!);
        if (u.act === "cancel") { T.end = `cancelled: ${u.why}`; break; }
        if (u.act === "move") { entry = u.entry; T.moves++; c.zone = { ...c.zone, px: u.entry, asOf: u.zoneAsOf }; }
      }
      if (!resting) {
        if (s * (X.hours[k]![1] - j.stop) <= 0) { T.end = "the kill traded before it confirmed"; break; }
        if (!meets(k)) { unmet = true; continue; }
        if (!unmet) continue;
        entry = c.confirm.px;
        if ((Math.abs(entry - j.stop) / entry) * 100 > TF_RULES[tf].maxStopPct) { T.end = "confirmed, but the stop would be too wide"; break; }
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
