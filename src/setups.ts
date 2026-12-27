// Turn a coin's signals into trade ideas with an entry, a structural invalidation, a target and the R:R between them.
// The scanner proposes; it never places orders.
import { chartOf } from "./charts/settings.ts";
import type { Config } from "./config.ts";
import { HOLD } from "./flow-events.ts";
import { confluence, round } from "./stats.ts";
import type { Features, Idea, Signal } from "./types.ts";

type Draft = Omit<Idea, "score" | "rr" | "signals">;

/** Stops closer than this many 1h ATRs get widened, so a tight stop cannot inflate the R:R. */
const MIN_STOP_ATR = 0.75;

export function finish(d: Draft, atr: number, signals: Signal[], minStopAtr = MIN_STOP_ATR): Idea | null {
  let stop = d.stop;
  const minDist = minStopAtr * atr;
  if (d.side === "long" && d.entry - stop < minDist) stop = d.entry - minDist;
  if (d.side === "short" && stop - d.entry < minDist) stop = d.entry + minDist;
  const risk = Math.abs(d.entry - stop);
  const reward = d.side === "long" ? d.target - d.entry : d.entry - d.target;
  if (!(risk > 0) || !(reward > 0)) return null;
  const rr = reward / risk;
  return { ...d, ...(d.zone != null ? { zone: round(d.zone, 6) } : {}), stop: round(stop, 6), target: round(d.target, 6), entry: round(d.entry, 6), rr: round(rr, 2), signals, score: scoreIdea(signals) };
}

/**
 * Score = surprise × confluence(k), hypertrade's materiality shape:
 *   surprise    largest |z| among the coin's signals
 *   confluence  1 + 0.25 per extra independent class (price, positioning, flow), capped at 1.5
 * R:R is not in it. Stop and target both come off the stretch, so the quoted R:R grows with the same move that makes the
 * z, and in the replay (src/replay.ts) the ideas quoted at the highest R:R hit their target least often. `rr` stays its
 * own field and the minRR gate still applies.
 */
export function scoreIdea(signals: Signal[]): number {
  const surprise = Math.max(0, ...signals.map((s) => Math.abs(s.z ?? 0)));
  const k = new Set(signals.map((s) => s.source)).size;
  return round(surprise * confluence(k), 3);
}

/** Where each setup enters. "level": the signal is about a level, so the limit waits at the idea's own `zone`. "price":
 * the signal is the move itself (or the reclaim, once it has closed back inside), so the limit goes at the current price. */
export const ENTRY_AT: Record<Idea["setup"], "level" | "price"> = {
  trend_pullback: "level",
  sweep_reclaim: "price",
  fade_extension: "price",
  flush_reversion: "price",
  squeeze_exhaustion: "price",
  short_squeeze_loading: "price",
  long_squeeze_loading: "price",
  climax_follow: "price",
};

export const fmt = (x: number) => (x >= 100 ? x.toFixed(1) : x >= 1 ? x.toFixed(3) : x.toPrecision(4));

/** Signals of another chart or another kind of setup: they never lift an hourly idea's score. */
const TREND_KINDS: Signal["kind"][] = ["trend_pullback", "flow_event", "liquidity_sweep"];

/** The ideas from the hourly read: the 1h chart's own, and the channel break and pullback the 4h and 1d charts take from
 * the same bars. The rest of the 4h, 1d and 1w ideas come from src/charts/read.ts. Each carries its chart in `tf`, and
 * only setups its chart has on are proposed. */
export function buildIdeas(coin: string, f: Features, all: Signal[], cfg: Config): Idea[] {
  // The trend setups score on their own signal; the stretch setups on the rest, so neither lifts the other's score.
  const signals = all.filter((s) => !TREND_KINDS.includes(s.kind));
  const has = (k: Signal["kind"]) => signals.find((s) => s.kind === k);
  const atr = f.atr1h;
  if (!atr || f.hi24h == null || f.lo24h == null) return [];
  const t = cfg.thresholds;
  const e = f.mark;
  const out: Idea[] = [];
  const push = (d: Draft) => {
    const i = finish({ ...d, tf: "1h" }, atr, signals);
    if (i) out.push(i);
  };

  const dev = has("price_deviation");
  const collapse = has("oi_collapse");
  const squeeze = has("squeeze_loading");
  const fundZ = f.fundingZ ?? 0;
  const oiUp = f.oiChg24hZ != null && f.oiChg24hZ >= t.oiZ;

  // 1. Fade an extension that the crowd chased (funding hot or OI built into it) or that is already rejecting.
  if (dev && f.range72h && !collapse) {
    const up = (dev.z ?? 0) > 0;
    const crowded = (up ? fundZ : -fundZ) >= t.fundingZ;
    const rejecting = up ? e <= f.hi24h - 0.5 * atr : e >= f.lo24h + 0.5 * atr;
    if (crowded || oiUp || rejecting) {
      const why = [crowded ? "funding crowded the same way" : null, oiUp ? "OI built into the move" : null, rejecting ? "already off the extreme" : null].filter(Boolean).join(", ");
      push(
        up
          ? { coin, side: "short", setup: "fade_extension", entry: e, zone: f.hi24h, stop: f.hi24h + 0.5 * atr, target: f.range72h.mid, thesis: `Stretched up and ${why}; mean reversion to the 72h midpoint.`, invalidation: `Acceptance above ${fmt(f.hi24h + 0.5 * atr)} (24h high + 0.5 ATR).` }
          : { coin, side: "long", setup: "fade_extension", entry: e, zone: f.lo24h, stop: f.lo24h - 0.5 * atr, target: f.range72h.mid, thesis: `Stretched down and ${why}; mean reversion to the 72h midpoint.`, invalidation: `Acceptance below ${fmt(f.lo24h - 0.5 * atr)} (24h low − 0.5 ATR).` },
      );
    }
  }

  // 2. OI collapse: positions closed on the move. The trade is that the move was the closing and gives half back; whether the
  // closing is over is for the checks after this to show.
  if (collapse && f.ret24hPct != null) {
    const half = 0.5 * (f.hi24h - f.lo24h);
    if (f.ret24hPct < 0) {
      push({ coin, side: "long", setup: "flush_reversion", entry: e, zone: f.lo24h, stop: f.lo24h - 0.5 * atr, target: f.lo24h + half, thesis: "Longs closing (price down, OI collapsing). If that selling is done, half of the day's range is the retrace.", invalidation: `New low under ${fmt(f.lo24h - 0.5 * atr)} after the flush.` });
    } else {
      push({ coin, side: "short", setup: "squeeze_exhaustion", entry: e, zone: f.hi24h, stop: f.hi24h + 0.5 * atr, target: f.hi24h - half, thesis: "Shorts closing (price up, OI collapsing). If that buying is done, half of the day's range is the retrace.", invalidation: `New high above ${fmt(f.hi24h + 0.5 * atr)} with OI rebuilding.` });
    }
  }

  // 3. Squeeze loading: one side keeps adding and paying funding while price refuses to move their way.
  if (squeeze && f.range72h) {
    if ((squeeze.z ?? 0) > 0) {
      push({ coin, side: "long", setup: "short_squeeze_loading", entry: e, zone: f.range72h.lo, stop: f.range72h.lo - 0.25 * atr, target: f.range72h.hi, thesis: "Shorts adding and paying funding while price holds; a push through the range high forces them out.", invalidation: `Loss of the 72h range low ${fmt(f.range72h.lo)}.` });
    } else {
      push({ coin, side: "short", setup: "long_squeeze_loading", entry: e, zone: f.range72h.hi, stop: f.range72h.hi + 0.25 * atr, target: f.range72h.lo, thesis: "Longs adding and paying funding while price stalls; a break of the range low forces them out.", invalidation: `Break above the 72h range high ${fmt(f.range72h.hi)}.` });
    }
  }

  out.push(...trendIdeas(coin, f, all), ...flowEventIdeas(coin, f, all));
  return out.filter((i) => cfg.charts[chartOf(i)]?.on && cfg.charts[chartOf(i)]!.setups.includes(i.setup)).sort((a, b) => b.score - a.score);
}

/**
 * The trend pullback (src/auction.ts). The side comes from the daily trend, the levels from the auction: the entry zone
 * is yesterday's POC, the stop sits beyond yesterday's value, the target is the trend's 20-day extreme. Both sides.
 */
export function trendIdeas(coin: string, f: Features, signals: Signal[]): Idea[] {
  const out: Idea[] = [];
  const e = f.mark;
  const p = f.auction?.pullback ?? null;
  const psig = signals.find((s) => s.kind === "trend_pullback");
  if (p && psig) {
    const long = p.trend.side === "long";
    const i = finish(
      {
        coin,
        side: p.trend.side,
        setup: "trend_pullback",
        tf: "1D trend, 4h entry",
        entry: e,
        zone: p.value.poc,
        stop: long ? p.value.val - 0.25 * p.atr4h : p.value.vah + 0.25 * p.atr4h,
        target: p.trend.extreme,
        thesis: `Daily trend ${long ? "up" : "down"}, price back in yesterday's value; ladder toward the POC ${fmt(p.value.poc)}, target the 20-day ${long ? "high" : "low"}.`,
        invalidation: `A 4h close ${long ? "below" : "above"} yesterday's value ${fmt(long ? p.value.val : p.value.vah)}.`,
      },
      f.atr1h ?? 0,
      [psig],
    );
    if (i) out.push(i);
  }
  return out;
}

/**
 * With the climax (src/flow-events.ts), in whichever direction the hour went, read on the last closed hours and held 72h.
 * The fade of the same move is proposed by fade_extension above; neither is preferred here. Stop: a quarter of the day's
 * path beyond the 24h extreme on the other side. Target: the coin's own median 72h excursion.
 */
export function flowEventIdeas(coin: string, f: Features, signals: Signal[]): Idea[] {
  const ev = f.flowEvents?.climax;
  const sig = signals.find((s) => s.kind === "flow_event");
  if (!ev || !sig) return [];
  const long = ev.side === "long";
  const e = f.mark;
  const stop = long ? ev.low24h - 0.25 * ev.dayPath : ev.high24h + 0.25 * ev.dayPath;
  const i = finish(
    {
      coin, side: ev.side, setup: "climax_follow", tf: `1h trigger, ${HOLD} hold`, entry: e, stop,
      target: e * (1 + (long ? ev.run72h : -ev.run72h)),
      thesis: `The coin's largest ${long ? "up" : "down"} hour in 30 days with OI staying in. The trade is that it carries; target its usual 72h run of ${(ev.run72h * 100).toFixed(1)}%.`,
      invalidation: `A trade ${long ? "under" : "over"} ${fmt(stop)} (24h ${long ? "low" : "high"} and a quarter of the day's path), or ${HOLD} after the trigger.`,
    },
    f.atr1h ?? 0,
    [sig],
  );
  return i ? [i] : [];
}
