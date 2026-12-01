// Short-then-long perp backtest: a dated list of orders replayed on daily bars with the parts the branch sim leaves out
// (src/branches/sim.ts is deliberately thin): maintenance margin per coin, the real hourly funding the venue charged,
// taker fees, slippage, isolated or cross margin, and liquidation on the day's adverse extreme. Pure: no I/O.
//
// Fills: an order fills at its day's close (or at the price it carries, for a resting limit), moved against the trader
// by the coin's slippage. Funding: the sum of the day's hourly rates times that day's closing notional; longs pay a
// positive rate, shorts receive it. Liquidation: checked before the day's orders, on positions already open, at the
// day's high (shorts) or low (longs). Isolated: a leg dies when its margin plus PnL falls to maintenance at that
// price, and its whole margin is lost. Cross: the account dies when equity, with every leg at its adverse extreme at
// once (conservative), falls below the sum of maintenance; everything closes and nothing is left.

export interface Bar {
  date: string; // YYYY-MM-DD, UTC day
  o: number;
  h: number;
  l: number;
  c: number;
  /** Sum of the day's hourly funding rates (positive: longs pay shorts). */
  fund: number;
}
export type Series = Record<string, Bar[]>;

export type Phase = "short" | "long";
export interface Order {
  date: string;
  coin: string;
  phase: Phase;
  action: "open" | "close";
  /** open: fraction of the leg's full target notional; close: fraction of what is open now (1 closes it). */
  frac: number;
  /** Fill price before slippage; default the day's close. */
  px?: number;
}

export type MarginMode = "isolated" | "cross";
export interface FlipConfig {
  capitalUsd: number;
  /** Share of equity per coin, summing to 1. */
  weights: Record<string, number>;
  leverage: Record<Phase, number>;
  margin: MarginMode;
  takerBps: number;
  slippageBps: Record<string, number>;
  /** Maintenance margin rate per coin (Hyperliquid: half the initial margin at max leverage). */
  mmr: Record<string, number>;
  orders: Order[];
  start: string;
  end: string;
  /**
   * Optional cap on the margin each phase posts, in USD. Set, each phase's legs together post exactly this much at
   * entry (notional = weight x budget x leverage), whatever the account is worth. Unset, each phase posts its whole
   * equity at the phase's first entry.
   */
  marginBudgetUsd?: number;
  /** Optional cap as a share of the equity at each phase's first entry (0.5 = half). Ignored if marginBudgetUsd is set. */
  marginBudgetPct?: number;
  /** Optional ceiling on initial margin at the day's closes, in USD: above it, every leg is trimmed pro rata at the close. */
  marginCeilingUsd?: number;
}

interface Position {
  coin: string;
  phase: Phase;
  sign: 1 | -1;
  qty: number;
  entry: number;
  lev: number;
  /** Isolated only: collateral in the position (posted less funding paid). */
  margin: number;
}

export interface LegStats {
  coin: string;
  phase: Phase;
  /** Price PnL realized on closes (before fees and funding). */
  pricePnl: number;
  feesUsd: number;
  slippageUsd: number;
  /** Funding paid (negative: received). */
  fundingUsd: number;
  /** Isolated: margin lost to a liquidation. Cross: the leg's share of the wipe. */
  liquidationUsd: number;
  netPnl: number;
  /** Largest notional held. */
  peakNotional: number;
  /** Initial margin at entry size (notional / leverage), the collateral the leg ties up. */
  postedMargin: number;
  /** Smallest collateral that would never have hit maintenance on the day's adverse extremes, funding included. */
  liquidationProofMargin: number;
  /** Worst unrealized loss on an adverse extreme, $. */
  maeUsd: number;
  maeDate: string;
  /** Closest the leg came to its own liquidation price (isolated math), % of price. */
  minDistToLiqPct: number;
  minDistDate: string;
  avgEntry: number;
  avgExit: number;
  liquidated?: string;
}

export interface DayRow {
  date: string;
  equity: number;
  /** Equity with every open leg at its adverse extreme of the day at once. */
  equityWorst: number;
  grossNotional: number;
  /** Initial margin in use (notional / leverage) over equity. */
  marginUsePct: number;
  /** Maintenance over the worst-case equity: 100% is liquidation (cross). */
  maintPct: number;
  /** Cross: the uniform adverse move of every leg that would liquidate the account. Isolated: the nearest leg's. */
  distToLiqPct: number | null;
  perCoinDistPct: Record<string, number>;
}

export interface FlipResult {
  days: DayRow[];
  legs: LegStats[];
  liquidations: { date: string; coin: string; lossUsd: number }[];
  finalEquity: number;
  pnlUsd: number;
  returnPct: number;
  maxDrawdownPct: number;
  maxDrawdownIntrabarPct: number;
  maxDdPeakDate: string;
  maxDdTroughDate: string;
  maxDrawdownUsd: number;
  worstMargin: { date: string; marginUsePct: number; maintPct: number; distToLiqPct: number | null };
  peakMarginUse: { date: string; marginUsePct: number };
  feesUsd: number;
  slippageUsd: number;
  fundingUsd: number;
  /** Notional sold or covered to stay under marginCeilingUsd. */
  trimmedNotionalUsd: number;
}

const sideOf = (p: Phase): 1 | -1 => (p === "long" ? 1 : -1);
const key = (coin: string, phase: Phase) => `${coin}:${phase}`;

/** The price at which an isolated leg's margin plus PnL equals maintenance. */
export function isolatedLiqPx(pos: { sign: 1 | -1; qty: number; entry: number; margin: number }, mmr: number): number {
  const { sign, qty, entry, margin } = pos;
  if (qty <= 0) return NaN;
  return sign > 0 ? (qty * entry - margin) / (qty * (1 - mmr)) : (qty * entry + margin) / (qty * (1 + mmr));
}

/** Cross: the price of one leg, every other leg held at its mark, at which account equity meets total maintenance. */
export function crossLegLiqPx(sign: 1 | -1, qty: number, px: number, mmr: number, equity: number, maintOthers: number): number {
  if (qty <= 0) return NaN;
  return sign > 0 ? (maintOthers + qty * px - equity) / (qty * (1 - mmr)) : (qty * px + equity - maintOthers) / (qty * (1 + mmr));
}

/** Uniform adverse move (fraction) of every leg that takes cross equity down to maintenance; null when none can. */
export function crossDistToLiq(cash: number, legs: { sign: 1 | -1; qty: number; entry: number; px: number; mmr: number }[]): number | null {
  if (legs.length === 0) return null;
  const surplus = (x: number) => {
    let eq = cash;
    let maint = 0;
    for (const g of legs) {
      const p = g.px * (1 - g.sign * x);
      eq += g.sign * g.qty * (p - g.entry);
      maint += g.mmr * g.qty * p;
    }
    return eq - maint;
  };
  if (surplus(0) <= 0) return 0;
  // Longs can only fall 100%; shorts can rise without bound, so search up to +1000%.
  const hi = legs.every((g) => g.sign > 0) ? 0.999999 : 10;
  if (surplus(hi) > 0) return null;
  let a = 0;
  let b = hi;
  for (let i = 0; i < 80; i++) {
    const m = (a + b) / 2;
    if (surplus(m) > 0) a = m;
    else b = m;
  }
  return a;
}

export function runFlip(cfg: FlipConfig, series: Series): FlipResult {
  const coins = Object.keys(cfg.weights);
  const byDate: Record<string, Map<string, Bar>> = {};
  for (const c of coins) {
    const m = new Map<string, Bar>();
    for (const b of series[c] ?? []) m.set(b.date, b);
    byDate[c] = m;
  }
  const grid = [...byDate[coins[0]!]!.keys()]
    .filter((d) => d >= cfg.start && d <= cfg.end && coins.every((c) => byDate[c]!.has(d)))
    .sort();
  const bar = (coin: string, date: string) => byDate[coin]!.get(date)!;

  const ordersByDate = new Map<string, Order[]>();
  for (const o of cfg.orders) ordersByDate.set(o.date, [...(ordersByDate.get(o.date) ?? []), o]);

  let cash = cfg.capitalUsd;
  const pos = new Map<string, Position>();
  const legs = new Map<string, LegStats>();
  const refEquity = new Map<Phase, number>();
  const fillsQty = new Map<string, { inQty: number; inVal: number; outQty: number; outVal: number }>();
  const cumFunding = new Map<string, number>();
  const liquidations: FlipResult["liquidations"] = [];
  const days: DayRow[] = [];
  let feesUsd = 0;
  let slippageUsd = 0;
  let fundingUsd = 0;
  let trimmedNotionalUsd = 0;

  const leg = (coin: string, phase: Phase): LegStats => {
    const k = key(coin, phase);
    let l = legs.get(k);
    if (!l) {
      l = {
        coin, phase, pricePnl: 0, feesUsd: 0, slippageUsd: 0, fundingUsd: 0, liquidationUsd: 0, netPnl: 0, peakNotional: 0, postedMargin: 0,
        liquidationProofMargin: 0, maeUsd: 0, maeDate: "", minDistToLiqPct: Infinity, minDistDate: "", avgEntry: 0, avgExit: 0,
      };
      legs.set(k, l);
    }
    return l;
  };
  const upnl = (p: Position, px: number) => p.sign * p.qty * (px - p.entry);
  const equityAt = (pxOf: (p: Position) => number) => {
    let eq = cash;
    for (const p of pos.values()) eq += (cfg.margin === "isolated" ? p.margin : 0) + upnl(p, pxOf(p));
    return eq;
  };
  const adverse = (p: Position, date: string) => (p.sign > 0 ? bar(p.coin, date).l : bar(p.coin, date).h);
  const liqPxNow = (p: Position, date: string) => {
    if (cfg.margin === "isolated") return isolatedLiqPx(p, cfg.mmr[p.coin]!);
    const c = bar(p.coin, date).c;
    let maintOthers = 0;
    for (const o of pos.values()) if (o !== p) maintOthers += cfg.mmr[o.coin]! * o.qty * bar(o.coin, date).c;
    return crossLegLiqPx(p.sign, p.qty, c, cfg.mmr[p.coin]!, equityAt((x) => bar(x.coin, date).c), maintOthers);
  };

  grid.forEach((date, i) => {
    // 1. Funding on legs held into this day, out of the leg's margin (isolated) or the account (cross).
    if (i > 0) {
      for (const p of pos.values()) {
        const b = bar(p.coin, date);
        const cost = p.sign * p.qty * b.c * b.fund;
        if (cfg.margin === "isolated") p.margin -= cost;
        else cash -= cost;
        fundingUsd += cost;
        leg(p.coin, p.phase).fundingUsd += cost;
        const k = key(p.coin, p.phase);
        cumFunding.set(k, (cumFunding.get(k) ?? 0) + cost);
      }
    }

    // 2a. Worst-wick loss of each leg held through the day, and the collateral that would have kept it alive.
    // Measured before the liquidation check, so a leg that gets liquidated today still records what it needed.
    if (i > 0) {
      for (const p of pos.values()) {
        const l = leg(p.coin, p.phase);
        const adv = adverse(p, date);
        const loss = upnl(p, adv);
        if (loss < l.maeUsd) {
          l.maeUsd = loss;
          l.maeDate = date;
        }
        const need = cfg.mmr[p.coin]! * p.qty * adv - loss + (cumFunding.get(key(p.coin, p.phase)) ?? 0);
        l.liquidationProofMargin = Math.max(l.liquidationProofMargin, need);
      }
    }

    // 2b. Liquidation on the day's adverse extreme.
    if (i > 0 && pos.size > 0) {
      if (cfg.margin === "isolated") {
        for (const [k, p] of [...pos]) {
          const liq = isolatedLiqPx(p, cfg.mmr[p.coin]!);
          const px = adverse(p, date);
          if (p.sign > 0 ? px <= liq : px >= liq) {
            const l = leg(p.coin, p.phase);
            l.liquidationUsd += p.margin;
            l.liquidated = date;
            l.minDistToLiqPct = 0;
            l.minDistDate = date;
            liquidations.push({ date, coin: `${p.coin} ${p.phase}`, lossUsd: p.margin });
            pos.delete(k);
          }
        }
      } else {
        const worst = equityAt((p) => adverse(p, date));
        let maint = 0;
        for (const p of pos.values()) maint += cfg.mmr[p.coin]! * p.qty * adverse(p, date);
        if (worst < maint) {
          const before = equityAt((p) => bar(p.coin, (days.at(-1)?.date ?? date)).c);
          for (const p of pos.values()) {
            const l = leg(p.coin, p.phase);
            l.liquidated = date;
            l.minDistToLiqPct = 0;
            l.minDistDate = date;
            l.liquidationUsd += before * (cfg.weights[p.coin] ?? 0); // the leg's share of what the wipe took
          }
          liquidations.push({ date, coin: "account (cross)", lossUsd: before });
          pos.clear();
          cash = 0;
        }
      }
    }

    // 3. Intrabar risk of the legs held through the day, at their adverse extremes (before the day's orders).
    let equityWorst = Infinity;
    let maintWorst = 0;
    if (i > 0 && pos.size > 0) {
      equityWorst = equityAt((p) => adverse(p, date));
      for (const p of pos.values()) {
        const l = leg(p.coin, p.phase);
        const adv = adverse(p, date);
        maintWorst += cfg.mmr[p.coin]! * p.qty * adv;
        const liq = liqPxNow(p, date);
        const advDist = Math.max(0, (p.sign > 0 ? adv - liq : liq - adv) / adv) * 100;
        if (advDist < l.minDistToLiqPct) {
          l.minDistToLiqPct = advDist;
          l.minDistDate = date;
        }
      }
    }

    // 4. Orders at this day's close: closes first, then opens.
    const todays = (ordersByDate.get(date) ?? []).slice().sort((a, b) => (a.action === b.action ? 0 : a.action === "close" ? -1 : 1));
    const preTradeEquity = equityAt((p) => bar(p.coin, date).c);
    const runOrders = (list: Order[]) => {
    for (const o of list) {
      const b = bar(o.coin, date);
      const ref = o.px ?? b.c;
      const sign = sideOf(o.phase);
      const slip = (cfg.slippageBps[o.coin] ?? 0) / 10000;
      const k = key(o.coin, o.phase);
      const l = leg(o.coin, o.phase);
      const f = fillsQty.get(k) ?? { inQty: 0, inVal: 0, outQty: 0, outVal: 0 };
      fillsQty.set(k, f);
      if (o.action === "close") {
        const p = pos.get(k);
        if (!p) continue;
        // Closing a long sells (fills lower), closing a short buys (fills higher).
        const fill = ref * (1 - sign * slip);
        const q = p.qty * Math.min(1, o.frac);
        const pnl = sign * q * (fill - p.entry);
        const fee = (cfg.takerBps / 10000) * q * fill;
        const slipCost = q * ref * slip;
        const share = q / p.qty;
        if (cfg.margin === "isolated") {
          cash += p.margin * share;
          p.margin -= p.margin * share;
        }
        cash += pnl - fee;
        p.qty -= q;
        l.pricePnl += pnl; // at the fill price: slippage is inside it and also reported on its own
        l.feesUsd += fee;
        l.slippageUsd += slipCost;
        feesUsd += fee;
        slippageUsd += slipCost;
        f.outQty += q;
        f.outVal += q * ref;
        if (p.qty <= 1e-12) pos.delete(k);
      } else {
        if (!refEquity.has(o.phase)) refEquity.set(o.phase, preTradeEquity);
        const lev = cfg.leverage[o.phase];
        const fill = ref * (1 + sign * slip);
        const sizingBase = cfg.marginBudgetUsd ?? refEquity.get(o.phase)! * (cfg.marginBudgetPct ?? 1);
        let notional = (cfg.weights[o.coin] ?? 0) * sizingBase * lev * o.frac;
        const marginNeed = notional / lev;
        const fee = (cfg.takerBps / 10000) * notional;
        if (cfg.margin === "isolated" && marginNeed + fee > cash) notional = Math.max(0, (cash / (1 + (cfg.takerBps / 10000) * lev)) * lev);
        if (notional <= 0) continue;
        const q = notional / fill;
        const m = notional / lev;
        const fee2 = (cfg.takerBps / 10000) * notional;
        const slipCost = q * ref * slip;
        let p = pos.get(k);
        if (!p) {
          p = { coin: o.coin, phase: o.phase, sign, qty: 0, entry: 0, lev, margin: 0 };
          pos.set(k, p);
        }
        p.entry = (p.entry * p.qty + fill * q) / (p.qty + q);
        p.qty += q;
        if (cfg.margin === "isolated") {
          cash -= m;
          p.margin += m;
        }
        cash -= fee2;
        l.feesUsd += fee2;
        l.slippageUsd += slipCost;
        feesUsd += fee2;
        slippageUsd += slipCost;
        l.postedMargin += m;
        f.inQty += q;
        f.inVal += q * ref;
      }
    }
    };
    runOrders(todays);

    // 4b. Margin ceiling: if initial margin at today's closes is above the ceiling, trim every leg by the same share.
    if (cfg.marginCeilingUsd !== undefined && pos.size > 0) {
      let imNow = 0;
      for (const p of pos.values()) imNow += (p.qty * bar(p.coin, date).c) / p.lev;
      if (imNow > cfg.marginCeilingUsd * 1.0001) {
        const frac = 1 - cfg.marginCeilingUsd / imNow;
        for (const p of pos.values()) trimmedNotionalUsd += p.qty * frac * bar(p.coin, date).c;
        runOrders([...pos.values()].map((p) => ({ date, coin: p.coin, phase: p.phase, action: "close" as const, frac })));
      }
    }

    // 5. The day's snapshot, after the trades.
    let gross = 0;
    let im = 0;
    const perCoinDist: Record<string, number> = {};
    for (const p of pos.values()) {
      const b = bar(p.coin, date);
      const n = p.qty * b.c;
      gross += n;
      im += n / p.lev;
      const l = leg(p.coin, p.phase);
      l.peakNotional = Math.max(l.peakNotional, n);
      // Distance to the leg's own liquidation price (cross: that coin alone moving, the others held at the close).
      const liq = liqPxNow(p, date);
      const dist = Math.max(0, (p.sign > 0 ? b.c - liq : liq - b.c) / b.c) * 100;
      perCoinDist[p.coin] = dist;
    }
    const equity = equityAt((p) => bar(p.coin, date).c);
    let distToLiq: number | null = null;
    if (pos.size > 0) {
      if (cfg.margin === "cross") {
        const x = crossDistToLiq(
          cash,
          [...pos.values()].map((p) => ({ sign: p.sign, qty: p.qty, entry: p.entry, px: bar(p.coin, date).c, mmr: cfg.mmr[p.coin]! })),
        );
        distToLiq = x === null ? null : x * 100;
      } else distToLiq = Math.min(...Object.values(perCoinDist));
    }
    days.push({
      date,
      equity,
      equityWorst: Math.min(equity, equityWorst),
      grossNotional: gross,
      marginUsePct: equity > 0 ? (im / equity) * 100 : 0,
      maintPct: maintWorst === 0 ? 0 : equityWorst > 0 ? (maintWorst / equityWorst) * 100 : Infinity,
      distToLiqPct: distToLiq,
      perCoinDistPct: perCoinDist,
    });
  });

  // Close-to-close and intrabar drawdown against the running closing high.
  let peak = -Infinity;
  let peakDate = "";
  let dd = 0;
  let ddI = 0;
  let ddUsd = 0;
  let ddPeak = "";
  let ddTrough = "";
  for (const d of days) {
    if (d.equity > peak) {
      peak = d.equity;
      peakDate = d.date;
    }
    dd = Math.max(dd, (peak - d.equity) / peak);
    const x = (peak - d.equityWorst) / peak;
    if (x > ddI) {
      ddI = x;
      ddUsd = peak - d.equityWorst;
      ddPeak = peakDate;
      ddTrough = d.date;
    }
  }
  const held = days.filter((d) => d.grossNotional > 0);
  const worstDay = held.reduce<DayRow | undefined>((w, d) => (!w || (d.distToLiqPct ?? Infinity) < (w.distToLiqPct ?? Infinity) ? d : w), undefined);
  const peakUse = held.reduce<DayRow | undefined>((w, d) => (!w || d.marginUsePct > w.marginUsePct ? d : w), undefined);

  for (const [k, l] of legs) {
    const f = fillsQty.get(k);
    l.avgEntry = f && f.inQty ? f.inVal / f.inQty : 0;
    l.avgExit = f && f.outQty ? f.outVal / f.outQty : 0;
    if (l.minDistToLiqPct === Infinity) l.minDistToLiqPct = NaN;
    // Slippage is already inside pricePnl (fills at the slipped price). An isolated leg's liquidation loss is the margin
    // left in it; the funding that drained it is counted under funding.
    l.netPnl = l.pricePnl - l.feesUsd - l.fundingUsd - l.liquidationUsd;
  }

  const finalEquity = days.at(-1)?.equity ?? cfg.capitalUsd;
  return {
    days,
    legs: [...legs.values()],
    liquidations,
    finalEquity,
    pnlUsd: finalEquity - cfg.capitalUsd,
    returnPct: (finalEquity / cfg.capitalUsd - 1) * 100,
    maxDrawdownPct: dd * 100,
    maxDrawdownIntrabarPct: ddI * 100,
    maxDdPeakDate: ddPeak,
    maxDdTroughDate: ddTrough,
    maxDrawdownUsd: ddUsd,
    worstMargin: {
      date: worstDay?.date ?? "",
      marginUsePct: worstDay?.marginUsePct ?? 0,
      maintPct: worstDay?.maintPct ?? 0,
      distToLiqPct: worstDay?.distToLiqPct ?? null,
    },
    peakMarginUse: { date: peakUse?.date ?? "", marginUsePct: peakUse?.marginUsePct ?? 0 },
    feesUsd,
    slippageUsd,
    fundingUsd,
    trimmedNotionalUsd,
  };
}

// ---- Order plans -------------------------------------------------------------------------------------------------

export interface CalendarPlan {
  shortOpen: string[];
  shortClose: string[];
  longOpen: string[];
  longClose: string[];
}

/** Equal tranches on fixed dates: no knowledge of where the top or the bottom was. */
export function calendarOrders(coins: string[], plan: CalendarPlan): Order[] {
  const out: Order[] = [];
  const opens = (dates: string[], phase: Phase) => dates.forEach((date) => coins.forEach((coin) => out.push({ date, coin, phase, action: "open", frac: 1 / dates.length })));
  // Close fractions are of what is still open: 1/3, then 1/2, then all.
  const closes = (dates: string[], phase: Phase) =>
    dates.forEach((date, j) => coins.forEach((coin) => out.push({ date, coin, phase, action: "close", frac: 1 / (dates.length - j) })));
  opens(plan.shortOpen, "short");
  closes(plan.shortClose, "short");
  opens(plan.longOpen, "long");
  closes(plan.longClose, "long");
  return out;
}

/** Longs as resting bids at fixed discounts under a reference close, live from `from` to `until`; a bid the market never
 * reached buys at the close of `until`. Fills at the bid, or at the open when the day gaps through it. */
export function ladderLongs(series: Series, coins: string[], refDate: string, from: string, until: string, discounts: number[]): Order[] {
  const out: Order[] = [];
  for (const coin of coins) {
    const bars = series[coin]!;
    const ref = bars.find((b) => b.date === refDate)!.c;
    for (const d of discounts) {
      const bid = ref * (1 - d);
      const hit = bars.find((b) => b.date >= from && b.date <= until && b.l <= bid);
      if (hit) out.push({ date: hit.date, coin, phase: "long", action: "open", frac: 1 / discounts.length, px: Math.min(bid, hit.o) });
      else out.push({ date: until, coin, phase: "long", action: "open", frac: 1 / discounts.length });
    }
  }
  return out;
}

/** Hindsight upper bound: per coin, short the highest close of the entry window, cover and flip long at the lowest close
 * of the bottom window, sell the highest close of the exit window. Not tradable; it says what perfect timing was worth. */
export function idealOrders(series: Series, coins: string[], w: { top: [string, string]; bottom: [string, string]; exit: [string, string] }): Order[] {
  const out: Order[] = [];
  const pick = (coin: string, [a, b]: [string, string], hi: boolean) =>
    series[coin]!.filter((x) => x.date >= a && x.date <= b).reduce((best, x) => (hi ? x.c > best.c : x.c < best.c) ? x : best).date;
  for (const coin of coins) {
    const top = pick(coin, w.top, true);
    const bottom = pick(coin, w.bottom, false);
    const exit = pick(coin, w.exit, true);
    out.push({ date: top, coin, phase: "short", action: "open", frac: 1 });
    out.push({ date: bottom, coin, phase: "short", action: "close", frac: 1 });
    out.push({ date: bottom, coin, phase: "long", action: "open", frac: 1 });
    out.push({ date: exit, coin, phase: "long", action: "close", frac: 1 });
  }
  return out;
}

/** Spot buy and hold at the same weights from the first day's close, no leverage, one taker fee in. */
export function holdCurve(series: Series, weights: Record<string, number>, capital: number, start: string, end: string, takerBps: number) {
  const coins = Object.keys(weights);
  const dates = series[coins[0]!]!.map((b) => b.date).filter((d) => d >= start && d <= end);
  const px = (c: string, d: string) => series[c]!.find((b) => b.date === d)!.c;
  const net = capital * (1 - takerBps / 10000);
  const qty = Object.fromEntries(coins.map((c) => [c, (weights[c]! * net) / px(c, dates[0]!)]));
  return dates.map((d) => ({ date: d, equity: coins.reduce((s, c) => s + qty[c]! * px(c, d), 0) }));
}
