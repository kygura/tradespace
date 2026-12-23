// Turn a coin's signals into trade ideas with an entry, a structural invalidation, a target and the R:R between them.
// The scanner proposes; it never places orders.
import type { Config } from "./config.ts";
import { type FlowEvent, HOLD, TARGET_PCT } from "./flow-events.ts";
import { confluence, round } from "./stats.ts";
import type { Features, Idea, Signal } from "./types.ts";

type Draft = Omit<Idea, "score" | "rr" | "signals">;

/** Stops closer than this many ATRs get widened, so a tight stop cannot inflate the R:R. */
const MIN_STOP_ATR = 0.75;

function finish(d: Draft, f: Features, signals: Signal[]): Idea | null {
  const atr = f.atr1h ?? 0;
  let stop = d.stop;
  const minDist = MIN_STOP_ATR * atr;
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
  balance_breakout: "level",
  sweep_reclaim: "price",
  fade_extension: "price",
  flush_reversion: "price",
  squeeze_exhaustion: "price",
  short_squeeze_loading: "price",
  long_squeeze_loading: "price",
  climax_buy: "price",
  flush_buy: "price",
};

const fmt = (x: number) => (x >= 100 ? x.toFixed(1) : x >= 1 ? x.toFixed(3) : x.toPrecision(4));

const TREND_KINDS: Signal["kind"][] = ["range_breakout", "trend_pullback", "flow_event"];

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
    const i = finish(d, f, signals);
    if (i) out.push(i);
  };

  const dev = has("price_deviation");
  const collapse = has("oi_collapse");
  const squeeze = has("squeeze_loading");
  const fundZ = f.fundingZ ?? 0;
  const oiUp = f.oiChg24h != null && f.oiChg24h >= t.oiBuild24h;

  // 1. Fade an extension that the crowd chased (funding hot or OI built into it) or that is already rejecting.
  if (dev && f.range72h && !collapse) {
    const up = (dev.z ?? 0) > 0;
    const crowded = up ? fundZ >= 1.5 || f.fundingApr >= 20 : fundZ <= -1.5 || f.fundingApr <= -10;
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

  // 2. OI collapse: forced exits are done, the move that caused them tends to retrace.
  if (collapse && f.ret24hPct != null) {
    const half = 0.5 * (f.hi24h - f.lo24h);
    if (f.ret24hPct < 0) {
      push({ coin, side: "long", setup: "flush_reversion", entry: e, zone: f.lo24h, stop: f.lo24h - 0.5 * atr, target: f.lo24h + half, thesis: "Longs flushed (price down, OI collapsing); the forced selling is spent, half of the day's range retraces.", invalidation: `New low under ${fmt(f.lo24h - 0.5 * atr)} after the flush.` });
    } else {
      push({ coin, side: "short", setup: "squeeze_exhaustion", entry: e, zone: f.hi24h, stop: f.hi24h + 0.5 * atr, target: f.hi24h - half, thesis: "Shorts squeezed out (price up, OI collapsing); without fresh buyers the squeeze gives back half the range.", invalidation: `New high above ${fmt(f.hi24h + 0.5 * atr)} with OI rebuilding.` });
    }
  }

  // 3. Squeeze loading: one side keeps adding and paying funding while price refuses to move their way.
  if (squeeze && f.range72h) {
    if ((squeeze.z ?? 0) > 0) {
      push({ coin, side: "long", setup: "short_squeeze_loading", entry: e, zone: f.range72h.lo, stop: f.range72h.lo - 0.25 * atr, target: f.range72h.hi, thesis: "Shorts adding and paying funding while price holds; a push through the range high forces them out.", invalidation: `Loss of the 72h range low ${fmt(f.range72h.lo)}.` });
    } else {
      push({ coin, side: "short", setup: "long_squeeze_loading", entry: e, zone: f.range72h.hi, stop: f.range72h.hi + 0.25 * atr, target: f.range72h.lo, thesis: "Longs adding and paying hot funding while price stalls; a break of the range low forces them out.", invalidation: `Break above the 72h range high ${fmt(f.range72h.hi)}.` });
    }
  }

  // 4. Sweep reclaim: a wick cleared the stops resting beyond an obvious level and the bar closed back inside. Long after
  // a low sweep, short after a high one; the stop sits past the wick, the target is the 72h midpoint when that clears
  // the R:R bar, else the far edge of the range.
  const sw = has("liquidity_sweep") ? f.sweep : null;
  if (sw && f.range72h) {
    const long = sw.side === "low";
    const lvl = `${sw.tf} ${sw.level.key} ${fmt(sw.level.px)}`;
    const base: Omit<Draft, "target"> = long
      ? { coin, side: "long", setup: "sweep_reclaim", entry: e, zone: sw.level.px, stop: sw.extreme - 0.25 * atr, thesis: `Swept the ${lvl} and closed back above it; the stops under it are cleared, a reclaim trades back into the 72h range.`, invalidation: `Trade under the sweep low ${fmt(sw.extreme - 0.25 * atr)} (wick − 0.25 ATR).` }
      : { coin, side: "short", setup: "sweep_reclaim", entry: e, zone: sw.level.px, stop: sw.extreme + 0.25 * atr, thesis: `Swept the ${lvl} and closed back below it; the stops over it are cleared, a rejection trades back into the 72h range.`, invalidation: `Trade over the sweep high ${fmt(sw.extreme + 0.25 * atr)} (wick + 0.25 ATR).` };
    const tries = [f.range72h.mid, long ? f.range72h.hi : f.range72h.lo].map((target) => finish({ ...base, target }, f, signals)).filter((i): i is Idea => i != null);
    const pick = tries.find((i) => i.rr >= cfg.minRR) ?? tries.sort((a, b) => b.rr - a.rr)[0];
    if (pick) out.push(pick);
  }

  out.push(...trendIdeas(coin, f, all, cfg.trendSetups));
  out.push(...flowEventIdeas(coin, f, all, cfg.flowEventSetups));
  return out.sort((a, b) => b.score - a.score);
}

/**
 * The two trend setups (src/auction.ts). The side comes from the channel break or the daily trend, the levels from the
 * auction: the entry zone is the broken edge (breakout) or yesterday's POC (pullback), the stop sits back inside value
 * past its POC (breakout) or beyond yesterday's value (pullback), the target is the measured move of the channel
 * (breakout) or the trend's 20-day extreme (pullback). Both sides, each tagged with its timeframe.
 */
export function trendIdeas(coin: string, f: Features, signals: Signal[], enabled: Config["trendSetups"] = ["breakout_1d", "breakout_4h", "pullback"]): Idea[] {
  const a = f.auction;
  if (!a) return [];
  const on = new Set(enabled);
  const out: Idea[] = [];
  const e = f.mark;
  for (const b of [on.has("breakout_1d") ? a.breakout1d : null, on.has("breakout_4h") ? a.breakout4h : null]) {
    if (!b) continue;
    const sig = signals.find((s) => s.kind === "range_breakout" && (s.z ?? 0) > 0 === (b.side === "long") && s.text.startsWith(b.tf));
    if (!sig) continue;
    const height = b.channelHi - b.channelLo;
    const long = b.side === "long";
    const stop = long ? b.value.poc - 0.25 * b.atr : b.value.poc + 0.25 * b.atr;
    const target = long ? b.level + height : b.level - height;
    const bal = b.balance ? " out of a three-day balance" : "";
    const i = finish(
      {
        coin,
        side: b.side,
        setup: "balance_breakout",
        tf: b.tf,
        entry: e,
        zone: b.level,
        stop,
        target,
        thesis: `${b.tf} close past the ${CHANNEL_TEXT} ${long ? "high" : "low"} and outside value${bal}; ladder the retest of ${fmt(b.level)}, target the channel's measured move.`,
        invalidation: `A ${b.tf} close back inside value past its POC ${fmt(b.value.poc)}.`,
      },
      f,
      [sig],
    );
    if (i) out.push(i);
  }
  const p = on.has("pullback") ? a.pullback : null;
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
      f,
      [psig],
    );
    if (i) out.push(i);
  }
  return out;
}

const CHANNEL_TEXT = "20-bar";

/**
 * The rare forced-flow setups (src/flow-events.ts): long only, read on the last closed hours and held 72h. Each scores on its
 * own signal. Stop 0.25 of the day's path under the 24h low; target the event's median 72h run in the replay; out after
 * 72h if neither is hit.
 */
export function flowEventIdeas(coin: string, f: Features, signals: Signal[], enabled: Config["flowEventSetups"] = ["climax_buy", "flush_buy"]): Idea[] {
  const r = f.flowEvents;
  if (!r) return [];
  const on = new Set(enabled);
  const out: Idea[] = [];
  const e = f.mark;
  const tf = `1h trigger, ${HOLD} hold`;
  const sigs = signals.filter((s) => s.kind === "flow_event");
  const add = (ev: FlowEvent, setup: "climax_buy" | "flush_buy", text: string, thesis: string) => {
    const sig = sigs.find((s) => s.text.startsWith(text));
    if (!sig) return;
    const stop = ev.low24h - 0.25 * ev.dayPath;
    const i = finish(
      { coin, side: "long", setup, tf, entry: e, stop, target: e * (1 + TARGET_PCT[ev.kind]), thesis, invalidation: `A trade under ${fmt(stop)} (24h low less a quarter of the day's path), or ${HOLD} after the trigger.` },
      f,
      [sig],
    );
    if (i) out.push(i);
  };
  if (on.has("climax_buy") && r.climax) add(r.climax, "climax_buy", "Upside climax", `Forced buying: a ${r.climax.z.toFixed(1)} sigma hour on ${r.climax.volumeX!.toFixed(1)}x volume with OI holding; buy with it and hold ${HOLD}.`);
  if (on.has("flush_buy") && r.flush) add(r.flush, "flush_buy", "OI flush", `Forced selling: OI ${(r.flush.oiChg24h! * 100).toFixed(1)}% in 24h on a falling price; buy the flush and hold ${HOLD}.`);
  return out;
}
