// The trade stream folded into what the detectors read (docs/onchain.md). Pure, apart from the clock passed in.
//
// Hyperliquid's ws `trades` channel gives every fill on a coin with both addresses: users = [buyer, seller], and `side`
// is the aggressor's ("B": the buyer took, "A": the seller did). Fills of one taker order share the order's hash, so a
// taker order is the fills with the same (coin, hash, taker). From those orders:
//   - SizeHist: each coin's taker-order notionals in hourly log-scaled histograms, so the size gate is the coin's own
//     rolling quantile (p99.9 over 7d by default) and the hour's notional can be set against the median hour;
//   - Flow: one address's taker notional per coin and side over a short window (15m), so an order split in slices counts
//     as one;
//   - Ranges: each coin's hourly high and low from the same trades, the 1h range the liquidation distance is measured in.
export type WsTrade = { coin: string; side: "A" | "B"; px: string; sz: string; time: number; hash: string; tid?: number; users: [string, string] };
export type Side = "long" | "short";

export type TakerOrder = { coin: string; taker: string; side: Side; notional: number; px: number; t: number; fills: number; hash: string };

/** The aggressor of a fill: the buyer when side is "B", the seller when "A". */
export const takerOf = (t: WsTrade): { taker: string; side: Side } => (t.side === "B" ? { taker: t.users[0].toLowerCase(), side: "long" } : { taker: t.users[1].toLowerCase(), side: "short" });

/** Groups fills into taker orders; an order is complete once no fill of it arrived for `idleMs`. */
export class TakerFolder {
  #open = new Map<string, TakerOrder & { last: number; pxSz: number; sz: number }>();
  add(trades: readonly WsTrade[], at: number): void {
    for (const tr of trades) {
      const px = Number(tr.px);
      const sz = Number(tr.sz);
      if (!(px > 0 && sz > 0) || !Array.isArray(tr.users)) continue;
      const { taker, side } = takerOf(tr);
      const key = `${tr.coin}|${tr.hash}|${taker}`;
      const o = this.#open.get(key);
      if (o) {
        o.notional += px * sz;
        o.pxSz += px * sz;
        o.sz += sz;
        o.fills += 1;
        o.last = at;
      } else this.#open.set(key, { coin: tr.coin, taker, side, notional: px * sz, px, t: tr.time || at, fills: 1, hash: tr.hash, last: at, pxSz: px * sz, sz });
    }
  }
  flush(now: number, idleMs = 2000): TakerOrder[] {
    const out: TakerOrder[] = [];
    for (const [k, o] of this.#open) {
      if (now - o.last < idleMs) continue;
      this.#open.delete(k);
      out.push({ coin: o.coin, taker: o.taker, side: o.side, notional: o.notional, px: o.pxSz / o.sz, t: o.t, fills: o.fills, hash: o.hash });
    }
    return out;
  }
  get size() {
    return this.#open.size;
  }
}

const BIN = 0.05;
const H = 3_600_000;
const binOf = (n: number) => Math.max(0, Math.floor(Math.log10(Math.max(1, n)) / BIN));
const binTop = (b: number) => 10 ** ((b + 1) * BIN);

/** One hour (UTC ms of its start), or one UTC day once it is older than a day (`d`): log bin → count, n, notional. */
export type HourHist = { h: number; n: number; notional: number; bins: Record<string, number>; d?: true };
const D = 24 * H;
export type SizeHistState = Record<string, HourHist[]>;

export class SizeHist {
  constructor(public state: SizeHistState = {}) {}
  add(coin: string, notional: number, t: number): void {
    const h = Math.floor(t / H) * H;
    const hours = (this.state[coin] ??= []);
    let cur = hours[hours.length - 1];
    if (!cur || cur.h !== h || cur.d) {
      cur = { h, n: 0, notional: 0, bins: {} };
      hours.push(cur);
    }
    cur.n += 1;
    cur.notional += notional;
    const b = String(binOf(notional));
    cur.bins[b] = (cur.bins[b] ?? 0) + 1;
  }
  /** Drops buckets older than the window and folds hours older than a day into day buckets, so 7d of a few hundred
   * coins stays small enough to write to the volume every few minutes. */
  prune(now: number, windowMs: number): void {
    for (const [coin, hours] of Object.entries(this.state)) {
      const out: HourHist[] = [];
      const days = new Map<number, HourHist>();
      for (const x of hours) {
        if (x.h + (x.d ? D : H) <= now - windowMs) continue;
        if (x.d || x.h >= now - D) {
          if (x.d) days.set(x.h, x);
          else out.push(x);
          continue;
        }
        const dh = Math.floor(x.h / D) * D;
        const day = days.get(dh) ?? { h: dh, n: 0, notional: 0, bins: {}, d: true as const };
        day.n += x.n;
        day.notional += x.notional;
        for (const [b, c] of Object.entries(x.bins)) day.bins[b] = (day.bins[b] ?? 0) + c;
        days.set(dh, day);
      }
      const all = [...days.values(), ...out].sort((a, z) => a.h - z.h || (a.d ? -1 : 1));
      if (all.length) this.state[coin] = all;
      else delete this.state[coin];
    }
  }
  #hours(coin: string, now: number, windowMs: number) {
    return (this.state[coin] ?? []).filter((x) => x.h + (x.d ? D : H) > now - windowMs && x.h <= now);
  }
  /** The upper edge of the bin holding quantile q (within 12% of the true value), and how many orders it rests on. */
  quantile(coin: string, q: number, now: number, windowMs: number): { value: number | null; n: number } {
    const merged = new Map<number, number>();
    let n = 0;
    for (const x of this.#hours(coin, now, windowMs)) {
      n += x.n;
      for (const [b, c] of Object.entries(x.bins)) merged.set(Number(b), (merged.get(Number(b)) ?? 0) + c);
    }
    if (!n) return { value: null, n };
    const want = q * n;
    let seen = 0;
    for (const b of [...merged.keys()].sort((a, z) => a - z)) {
      seen += merged.get(b)!;
      if (seen >= want) return { value: binTop(b), n };
    }
    return { value: null, n };
  }
  /** Taker notional of the hour that holds `t`, and the median of the complete hours before it (the last day's: older
   * hours are folded into days). */
  hourVsMedian(coin: string, t: number, windowMs: number): { hour: number; median: number | null } {
    const h = Math.floor(t / H) * H;
    const all = this.#hours(coin, t, windowMs).filter((x) => !x.d);
    const hour = all.find((x) => x.h === h)?.notional ?? 0;
    const past = all.filter((x) => x.h < h).map((x) => x.notional).sort((a, z) => a - z);
    return { hour, median: past.length >= 6 ? past[Math.floor(past.length / 2)]! : null };
  }
}

/** One address's taker notional per coin and side, over a rolling window. */
export class Flow {
  #rows = new Map<string, Array<{ t: number; notional: number }>>();
  add(o: TakerOrder): void {
    const k = `${o.taker}|${o.coin}|${o.side}`;
    const rows = this.#rows.get(k) ?? [];
    rows.push({ t: o.t, notional: o.notional });
    this.#rows.set(k, rows);
  }
  sum(taker: string, coin: string, side: Side, now: number, windowMs: number): number {
    return (this.#rows.get(`${taker}|${coin}|${side}`) ?? []).filter((r) => r.t > now - windowMs).reduce((s, r) => s + r.notional, 0);
  }
  prune(now: number, windowMs: number): void {
    for (const [k, rows] of this.#rows) {
      const kept = rows.filter((r) => r.t > now - windowMs);
      if (kept.length) this.#rows.set(k, kept);
      else this.#rows.delete(k);
    }
  }
}

export type RangeState = Record<string, Array<{ h: number; hi: number; lo: number; last: number }>>;

/** Hourly high, low and last price per coin, from the trades. */
export class Ranges {
  constructor(public state: RangeState = {}) {}
  add(coin: string, px: number, t: number): void {
    const h = Math.floor(t / H) * H;
    const rows = (this.state[coin] ??= []);
    const cur = rows[rows.length - 1];
    if (cur && cur.h === h) {
      cur.hi = Math.max(cur.hi, px);
      cur.lo = Math.min(cur.lo, px);
      cur.last = px;
    } else {
      rows.push({ h, hi: px, lo: px, last: px });
      if (rows.length > 48) rows.splice(0, rows.length - 48);
    }
  }
  last(coin: string): number | null {
    const rows = this.state[coin];
    return rows?.length ? rows[rows.length - 1]!.last : null;
  }
  /** Mean high-low of the last `n` complete hours; null until `n` of them were seen. */
  meanRange(coin: string, now: number, n = 14): number | null {
    const h = Math.floor(now / H) * H;
    const done = (this.state[coin] ?? []).filter((x) => x.h < h).slice(-n);
    return done.length >= n ? done.reduce((s, x) => s + (x.hi - x.lo), 0) / done.length : null;
  }
}
