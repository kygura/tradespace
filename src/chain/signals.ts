// The on-chain signals (docs/chain.md), all in code: every state below comes from a fixed rule on numbers that carry
// their source, never from the model (his rule, Dec 8: "We need to enforce deterministic action from deterministic
// code signals"). The model reads the states in the wake snapshot; it does not decide them.
import type { Src } from "../provenance.ts";
import type { SourceDoc } from "../desk/frames.ts";

export type Reading = { value: number; /** The time the data is as of (the bar or day it belongs to), ISO. */ asOf: string; src: Src };

export const LEVEL_IDS = ["realized", "lth", "sth", "balanced"] as const;
export type LevelId = (typeof LEVEL_IDS)[number];
export const LEVEL_LABEL: Record<LevelId, string> = { realized: "realized price", lth: "LTH cost basis", sth: "STH cost basis", balanced: "balanced price" };

export interface Level {
  id: LevelId;
  primary: Reading | null;
  /** The second source's reading, at its own date. */
  second: Reading | null;
  /** The primary source at the second's date against the second, in %. Null with no second source. */
  diffPct: number | null;
}

export type FlowId =
  | "realizedLoss1w" | "realizedCap" | "lthSupply" | "lthSupply5d" | "exIn3d" | "exOut3d" | "exNet3d"
  | "oiBtc4dPct" | "price4dPct" | "exposed1w" | "small1w" | "old5y1w" | "old5yMedian4w" | "vol1w";

export interface Signal {
  id: string;
  label: string;
  state: string;
  value: number;
  unit: string;
  /** The rule that turned the value into the state, in words. */
  rule: string;
  src: Src[];
}

/** Every threshold the signals use. Changing one changes the signal; nothing else decides it. */
export const RULES = {
  /** Price within this % of a level is "at" it. */
  levelAtPct: 0.5,
  /** Seven-day realized loss as a % of the realized cap. */
  lossCapitulationPct: 3,
  lossElevatedPct: 1,
  /** A five-day LTH supply change under this % of LTH supply is flat. */
  lthFlatPct: 0.05,
  /** Three-day exchange net flow beyond ± this many BTC. */
  netflowBtc: 10_000,
  /** Four-day change of futures OI in BTC beyond ± this %. */
  leveragePct: 3,
  /** Weekly change of supply on exposed-key addresses beyond ± this many BTC. */
  exposedBtc: 10_000,
  /** Weekly change of supply in wallets under 1 BTC beyond ± this many BTC. */
  smallBtc: 100,
  /** Coins five years and older moved this week, as a multiple of the median of the four weeks before. */
  oldSpikeX: 2,
  /** One-week realized volatility, annualised %. */
  volExtremePct: 100,
  volHighPct: 60,
  /** Two sources, or our level and Glassnode's, further apart than this % disagree. */
  crossPct: 2,
} as const;

const pct = (a: number, b: number) => (a / b - 1) * 100;
const r1 = (x: number) => Math.round(x * 10) / 10;

/** Turn the readings into signals. Pure: the same readings always give the same states. */
export function chainSignals(price: Reading | null, levels: Level[], flows: Partial<Record<FlowId, Reading>>): Signal[] {
  const out: Signal[] = [];
  const have = levels.filter((l): l is Level & { primary: Reading } => !!l.primary);
  if (price) {
    for (const l of have) {
      const p = pct(price.value, l.primary.value);
      const state = Math.abs(p) <= RULES.levelAtPct ? "at" : p > 0 ? "above" : "below";
      out.push({ id: `price_vs_${l.id}`, label: `price vs ${LEVEL_LABEL[l.id]}`, state, value: r1(p), unit: "%", rule: `within ±${RULES.levelAtPct}% is at, else above or below`, src: [price.src, l.primary.src] });
    }
    if (have.length) {
      const sorted = [...have].sort((a, b) => a.primary.value - b.primary.value);
      const below = sorted.filter((l) => l.primary.value <= price.value).at(-1);
      const above = sorted.find((l) => l.primary.value > price.value);
      const state = !below ? `below ${above!.id}` : !above ? `above ${below.id}` : `between ${below.id} and ${above.id}`;
      out.push({ id: "zone", label: "price zone", state, value: price.value, unit: "USD", rule: "the nearest level under price and the nearest over it", src: [price.src, ...have.map((l) => l.primary.src)] });
    }
  }
  const f = flows;
  if (f.realizedLoss1w && f.realizedCap) {
    const p = (f.realizedLoss1w.value / f.realizedCap.value) * 100;
    const state = p >= RULES.lossCapitulationPct ? "capitulation" : p >= RULES.lossElevatedPct ? "elevated" : "normal";
    out.push({ id: "realized_loss", label: "realized loss, 7 days, of realized cap", state, value: Math.round(p * 100) / 100, unit: "%", rule: `≥${RULES.lossCapitulationPct}% capitulation, ≥${RULES.lossElevatedPct}% elevated`, src: [f.realizedLoss1w.src, f.realizedCap.src] });
  }
  if (f.lthSupply5d && f.lthSupply) {
    const p = (f.lthSupply5d.value / f.lthSupply.value) * 100;
    const state = Math.abs(p) < RULES.lthFlatPct ? "flat" : p > 0 ? "rising" : "falling";
    out.push({ id: "lth_supply", label: "LTH supply, 5 days", state, value: Math.round(f.lthSupply5d.value), unit: "BTC", rule: `under ${RULES.lthFlatPct}% of LTH supply is flat`, src: [f.lthSupply5d.src, f.lthSupply.src] });
  }
  if (f.exNet3d) {
    const v = f.exNet3d.value;
    const state = v > RULES.netflowBtc ? "net inflow" : v < -RULES.netflowBtc ? "net outflow" : "balanced";
    out.push({ id: "exchange_netflow", label: "exchange net flow, 3 days", state, value: Math.round(v), unit: "BTC", rule: `beyond ±${RULES.netflowBtc.toLocaleString("en-US")} BTC`, src: [f.exNet3d.src] });
  }
  if (f.oiBtc4dPct && f.price4dPct) {
    const oi = f.oiBtc4dPct.value;
    const state = oi > RULES.leveragePct ? (f.price4dPct.value < 0 ? "rebuilt into the drop" : "building with price") : oi < -RULES.leveragePct ? "flushed" : "steady";
    out.push({ id: "leverage", label: "futures OI in BTC, 4 days", state, value: r1(oi), unit: "%", rule: `OI beyond ±${RULES.leveragePct}%; rebuilt when price fell over the same 4 days`, src: [f.oiBtc4dPct.src, f.price4dPct.src] });
  }
  if (f.exposed1w) {
    const v = f.exposed1w.value;
    const state = v < -RULES.exposedBtc ? "falling" : v > RULES.exposedBtc ? "rising" : "flat";
    out.push({ id: "exposed_supply", label: "supply on exposed-key addresses, 1 week", state, value: Math.round(v), unit: "BTC", rule: `beyond ±${RULES.exposedBtc.toLocaleString("en-US")} BTC`, src: [f.exposed1w.src] });
  }
  if (f.small1w) {
    const v = f.small1w.value;
    const state = v > RULES.smallBtc ? "accumulating" : v < -RULES.smallBtc ? "distributing" : "flat";
    out.push({ id: "small_wallets", label: "wallets under 1 BTC, 1 week", state, value: Math.round(v), unit: "BTC", rule: `beyond ±${RULES.smallBtc} BTC`, src: [f.small1w.src] });
  }
  if (f.old5y1w && f.old5yMedian4w && f.old5yMedian4w.value > 0) {
    const x = f.old5y1w.value / f.old5yMedian4w.value;
    out.push({ id: "old_coins", label: "coins 5y+ moved, 1 week", state: x >= RULES.oldSpikeX ? "spike" : "normal", value: Math.round(f.old5y1w.value), unit: "BTC", rule: `≥${RULES.oldSpikeX}x the median of the 4 weeks before is a spike (now ${r1(x)}x)`, src: [f.old5y1w.src, f.old5yMedian4w.src] });
  }
  if (f.vol1w) {
    const v = f.vol1w.value;
    out.push({ id: "realized_vol", label: "realized volatility, 1 week", state: v >= RULES.volExtremePct ? "extreme" : v >= RULES.volHighPct ? "high" : "normal", value: Math.round(v), unit: "%", rule: `annualised from 4h closes; ≥${RULES.volExtremePct}% extreme, ≥${RULES.volHighPct}% high`, src: [f.vol1w.src] });
  }
  return out;
}

/** Which of a Glassnode report's levels is which of ours, by its label. */
const GLASSNODE_MATCH: Record<LevelId, (label: string) => boolean> = {
  realized: (s) => /\brealized price\b/i.test(s) && !/holder|\b[ls]th\b|short|long/i.test(s),
  lth: (s) => /long-term holder|\blth\b/i.test(s),
  sth: (s) => /short-term holder|\bsth\b/i.test(s),
  balanced: (s) => /balanced price/i.test(s),
};

export interface GlassnodeCheck { id: LevelId; ours: number; theirs: number; diffPct: number; agree: boolean; label: string }

/** Our levels against the ones the newest Glassnode report states. One last stated by an older report is left out: ours moved on. */
export function glassnodeCheck(levels: readonly Level[], report: SourceDoc | null | undefined): GlassnodeCheck[] {
  if (!report) return [];
  const out: GlassnodeCheck[] = [];
  for (const l of levels) {
    if (!l.primary) continue;
    const g = report.levels.find((x) => GLASSNODE_MATCH[l.id](x.label) && x.hi == null && x.date === report.dataAsOf.slice(0, 10));
    if (!g) continue;
    const d = pct(l.primary.value, g.price);
    out.push({ id: l.id, ours: l.primary.value, theirs: g.price, diffPct: r1(d), agree: Math.abs(d) <= RULES.crossPct, label: g.label });
  }
  return out;
}

/** Annualised volatility (%) of a series of closes taken every `stepH` hours. Null under 3 closes. */
export function realizedVol(closes: readonly number[], stepH: number): number | null {
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) if (closes[i]! > 0 && closes[i - 1]! > 0) rets.push(Math.log(closes[i]! / closes[i - 1]!));
  if (rets.length < 2) return null;
  const m = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - m) ** 2, 0) / (rets.length - 1));
  return sd * Math.sqrt((24 / stepH) * 365) * 100;
}

export function median(xs: readonly number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}
