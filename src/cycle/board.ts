// The Regime page's board: hl-cycles' views worked out here (docs/cycle.md). The regime with its six stress signs, four
// gauges, the price with its states and phases, key levels, the Compass, trend against heat, and the macro figures
// behind it. Built once a UTC day from the cycle read's own inputs, so the regime here is the one the desk reads, plus
// what extra.ts fetches. Context for the reader: no score, size, limit, order, prompt or agent route reads it.
import type { Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { bandOf, buildLenses, computeCompass, HEADLINE_BANDS, type LensOut, type Unit } from "./compass.ts";
import { fetchExtra, type Extra } from "./extra.ts";
import { computeHtf, type HtfPhase } from "./htf.ts";
import type { CycleInputs, KeepInputs } from "./index.ts";
import { carry, DAY, onSpine, pct, zip, type Row, type Series } from "./indicators.ts";
import { computeRegime, makeCtx, wocPhase, type RegimeState, type WocPhase } from "./vector.ts";

export const CYCLE_BOARD_KEY = "cycle:board";
/** Blocks between two halvings: Bitcoin's own rule. */
const HALVING_BLOCKS = 210_000;
const YEAR = 365;
const PATH_DAYS = 90;
const DRAW_EVERY = 7;
const CORR_DAYS = 30;
const CORR_MIN = 10;

export type Gauge = { now: number | null; week: number | null; year: number | null };
export type LevelStatus = "holding" | "lost" | "contested";
export type Level = { key: string; label: string; value: number; /** Price against the level, in percent. */ gap: number; status: LevelStatus | null; /** Closes in a row on this side. */ closes: number };
export type Moved = { score: number | null; band: string | null; d7: number | null; d30: number | null };
export type Lens = Moved & { key: string; label: string; headline: boolean; inputs: { key: string; label: string; unit: Unit; value: number | null; pct: number | null; asOf: string | null }[] };
export type CycleBoard = {
  v: 1;
  at: string;
  /** The last closed UTC day read. */
  asOf: string;
  price: number;
  /** A stress sign's source is more than ten days behind. */
  stale: boolean;
  regime: { state: RegimeState | null; since: string | null; days: number | null; signs: { key: string; on: boolean; value: number | null; asOf: string | null }[] };
  phase: { name: HtfPhase | null; since: string | null };
  cost: WocPhase | null;
  gauges: { stress: Gauge; momentum: Gauge; fundamentals: Gauge; flows: Gauge };
  levels: Level[];
  compass: Moved & { line: [string, number][]; lenses: Lens[] };
  /** [trend, heat] a day, oldest first. */
  path: [number, number][];
  chart: { points: [day: string, price: number, avg200: number | null][]; states: [day: string, state: RegimeState][]; phases: [day: string, phase: HtfPhase][]; flips: { date: string; to: RegimeState; price: number }[]; halvings: string[] };
  macro: { dollar: number | null; us10y: number | null; us2y: number | null; fed: number | null; curve: number | null; corr: number | null; asOf: string | null };
  errors: string[];
};

export const isBoard = (x: unknown): x is CycleBoard => !!x && typeof x === "object" && (x as CycleBoard).v === 1 && Array.isArray((x as CycleBoard).levels);

const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const isoOr = (t: number | null) => (t == null ? null : iso(t));
const round = (v: number | null | undefined, d = 1) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const sig = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? null : Number(v.toPrecision(4)));

/** The UTC days the block count passed each multiple of 210,000. To within a day of the block's own time. */
export function halvings(blocks: Row[]): string[] {
  const out: string[] = [];
  let n = 0;
  for (const r of blocks) {
    n += r.v;
    if (n >= HALVING_BLOCKS * (out.length + 1)) out.push(iso(r.t));
  }
  return out;
}

/** Above it on the last two closes: holding. At or under it on both: lost. Else contested. */
export function levelStatus(price: number[], level: Series, i: number): LevelStatus | null {
  if (i < 1 || level[i] == null || level[i - 1] == null) return null;
  const a = price[i]! > level[i]!;
  const b = price[i - 1]! > level[i - 1]!;
  return a !== b ? "contested" : a ? "holding" : "lost";
}

function sameSide(price: number[], level: Series, i: number): number {
  const above = price[i]! > level[i]!;
  let k = 0;
  for (let j = i; j >= 0 && level[j] != null && price[j]! > level[j]! === above; j--) k++;
  return k;
}

function correlation(a: number[], b: number[]): number | null {
  const n = a.length;
  if (n < CORR_MIN) return null;
  const mean = (x: number[]) => x.reduce((s, v) => s + v, 0) / n;
  const [ma, mb] = [mean(a), mean(b)];
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < n; i++) {
    ab += (a[i]! - ma) * (b[i]! - mb);
    aa += (a[i]! - ma) ** 2;
    bb += (b[i]! - mb) ** 2;
  }
  return aa && bb ? ab / Math.sqrt(aa * bb) : null;
}

/** The first day of each run of one value. */
function runs<T extends string>(t: number[], x: (T | null)[]): [string, T][] {
  return x.flatMap((v, i) => (v != null && v !== x[i - 1] ? [[iso(t[i]!), v] as [string, T]] : []));
}

/** Null with no closed day to read. Pure. */
export function buildBoard(inputs: CycleInputs, extra: Extra, now: number): CycleBoard | null {
  const htf = computeHtf(inputs.price.map((r) => ({ t: r.t, c: r.v })), now);
  const n = htf.length;
  if (!n) return null;
  const L = n - 1;
  const spine = htf.map((p) => p.t);
  const price = htf.map((p) => p.c);
  const ctx = makeCtx(spine, price, { ...extra.series, ...inputs.series });
  const S = ctx.s;
  const reg = computeRegime(ctx);
  const heat = htf.map((p) => p.heat);
  // A year of scores, and the days the oldest one's 30-day change needs.
  const from = Math.max(0, n - YEAR - 31);
  const { lenses, headline } = computeCompass(buildLenses(ctx, heat, extra.alts), n, from);
  const lens = (k: string) => lenses.find((l) => l.key === k)!.score;

  /** A source can already hold part of today; nothing past the last closed day is read here. */
  const dated = (t: number | null) => (t == null ? null : iso(Math.min(t, spine[L]!)));
  const at = (x: Series, i: number) => (i >= 0 ? (x[i] ?? null) : null);
  const diff = (x: Series, k: number) => {
    const a = at(x, L);
    const b = at(x, L - k);
    return a == null || b == null ? null : round(a - b);
  };
  const gauge = (x: Series): Gauge => {
    const year = x.slice(Math.max(0, n - YEAR)).filter((v): v is number => v != null);
    return { now: round(at(x, L)), week: round(at(x, L - 7)), year: year.length ? round(year.reduce((a, b) => a + b, 0) / year.length) : null };
  };
  const moved = (x: Series, bands: readonly string[]): Moved => ({ score: round(at(x, L)), band: bandOf(at(x, L), bands), d7: diff(x, 7), d30: diff(x, 30) });

  // Key levels.
  const realized = zip(price, S("CapMVRVCur"), (p, m) => (m > 0 ? p / m : null));
  const mean = new Map<number, number>();
  let sum = 0;
  ctx.rows("CapMVRVCur").forEach((r, i) => mean.set(r.t, (sum += r.v) / (i + 1)));
  const meanMvrv = zip(realized, carry(spine.map((t) => mean.get(t) ?? null), 10), (a, b) => a * b);
  let paid = 0, coins = 0;
  const etf: Series = onSpine(ctx.rows("etf-flow-btc"), spine, true).map((f, i) => {
    if (f != null && f > 0) {
      paid += price[i]! * f;
      coins += f;
    }
    return coins > 0 ? paid / coins : null;
  });
  const levels = ([
    ["sth", "Recent buyers’ cost", reg.sth],
    ["tmm", "True market mean", reg.tmm],
    ["realized", "Realized price", realized],
    ["lth", "Long-term holders’ cost", S("lth_realized_price")],
    ["mean_mvrv", "Realized price at its mean multiple", meanMvrv],
    ["avg200", "200-day average", htf.map((p) => p.sma200)],
    ["etf", "ETF buyers’ cost, estimated", etf],
  ] as [string, string, Series][])
    .flatMap(([key, label, x]): Level[] => {
      const v = at(x, L);
      return v == null || v <= 0 ? [] : [{ key, label, value: round(v, 0)!, gap: round((price[L]! / v - 1) * 100)!, status: levelStatus(price, x, L), closes: sameSide(price, x, L) }];
    })
    .sort((a, b) => b.value - a.value);

  // Bitcoin against the S&P 500 over the last 30 trading days both have.
  const closeOn = new Map(spine.map((t, i) => [t, price[i]!]));
  const spx = ctx.rows("SP500").filter((r) => closeOn.has(r.t)).slice(-(CORR_DAYS + 1));
  const logs = (x: number[]) => x.slice(1).map((v, i) => Math.log(v / x[i]!));
  const macroDays = ["DTWEXBGS", "DGS10", "DGS2", "DFEDTARU", "T10Y2Y", "SP500"].map(ctx.asOf).filter((t): t is number => t != null);

  const phases = runs(spine, htf.map((p) => p.phase));
  const drawn = (i: number) => i === L || (L - i) % DRAW_EVERY === 0;
  return {
    v: 1,
    at: new Date(now).toISOString(),
    asOf: iso(spine[L]!),
    price: round(price[L]!, 0)!,
    stale: reg.stale,
    regime: {
      state: reg.cur,
      since: isoOr(reg.since),
      days: reg.since == null ? null : Math.round((spine[L]! - reg.since) / DAY),
      signs: reg.conditions.map((c) => ({ key: c.key, on: c.on, value: sig(c.value), asOf: dated(c.asOf) })),
    },
    phase: { name: htf[L]!.phase, since: htf[L]!.phase ? (phases.at(-1)?.[0] ?? null) : null },
    cost: wocPhase(price[L]!, reg.sth[L] ?? null, reg.tmm[L] ?? null),
    gauges: { stress: gauge(pct(reg.riskOff)), momentum: gauge(reg.momentum), fundamentals: gauge(lens("fundamentals")), flows: gauge(lens("flows")) },
    levels,
    compass: {
      ...moved(headline, HEADLINE_BANDS),
      line: spine.flatMap((t, i) => (i > L - YEAR && drawn(i) && headline[i] != null ? [[iso(t), round(headline[i])!] as [string, number]] : [])),
      lenses: lenses.map((l: LensOut) => ({
        key: l.key,
        label: l.label,
        headline: l.headline,
        ...moved(l.score, l.bands),
        inputs: l.inputs.map((x, j) => ({ key: x.key, label: x.label, unit: x.unit, value: sig(at(x.values, L)), pct: round(at(l.pcts[j]!, L)), asOf: dated(x.asOf) })),
      })),
    },
    path: htf.slice(-PATH_DAYS).flatMap((p) => (p.trend == null || p.heat == null ? [] : [[round(p.trend, 3)!, round(p.heat, 3)!] as [number, number]])),
    chart: {
      points: htf.flatMap((p, i) => (drawn(i) ? [[iso(p.t), sig(p.c)!, sig(p.sma200)] as [string, number, number | null]] : [])),
      states: runs(spine, reg.state),
      phases,
      flips: reg.flips.map((f) => ({ date: iso(f.t), to: f.to, price: round(f.price, 0)! })),
      halvings: halvings(ctx.rows("BlkCnt")),
    },
    macro: {
      dollar: round(at(lenses[0]!.inputs[0]!.values, L), 2),
      us10y: at(S("DGS10"), L),
      us2y: at(S("DGS2"), L),
      fed: at(S("DFEDTARU"), L),
      curve: at(S("T10Y2Y"), L),
      corr: round(correlation(logs(spx.map((r) => closeOn.get(r.t)!)), logs(spx.map((r) => r.v))), 2),
      asOf: macroDays.length ? iso(Math.min(...macroDays)) : null,
    },
    errors: extra.errors,
  };
}

/** Reads the rest, builds the board and saves it. A source that fails is asked once more after `againMs`. */
export async function saveBoard(kv: Kv, f: Fetch, env: Record<string, string | undefined>, inputs: CycleInputs, now: number, againMs = 120_000): Promise<CycleBoard | null> {
  let extra = await fetchExtra(f, env, now);
  if (extra.errors.length) {
    await new Promise((r) => setTimeout(r, againMs));
    const second = await fetchExtra(f, env, now);
    extra = { series: { ...extra.series, ...second.series }, alts: second.alts.length >= extra.alts.length ? second.alts : extra.alts, errors: second.errors };
  }
  const board = buildBoard(inputs, extra, now);
  if (board) await kv.set(CYCLE_BOARD_KEY, board);
  return board;
}

let saving = false;
/** What refreshCycle calls with a fresh read's inputs: the board is made on its own time, one at a time. */
export const boardKeeper = (kv: Kv, f: Fetch, env: Record<string, string | undefined>): KeepInputs => (inputs, now) => {
  if (saving) return;
  saving = true;
  saveBoard(kv, f, env, inputs, now)
    .catch((e) => console.error(`cycle board: ${e instanceof Error ? e.message : String(e)}`))
    .finally(() => (saving = false));
};
