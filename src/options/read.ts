// Options and dealer gamma by chart, from Deribit's public board: evidence for the chart readers, the checker and any
// agent (docs/options.md). Nothing here blocks a trade or changes an idea's score, side, stop or size.
//
//   by chart     each chart sees only the expiries that end inside its own reach (REACH), so a Friday expiry an hour away
//                never colours the weekly read
//   gamma        what a 1% move makes a delta hedger trade, in dollars: Black-76 on each contract's open interest at
//                Deribit's own mark IV and forward. How much there is and at which strikes needs no assumption
//   net, flip    whose gamma it is. Open interest doesn't say who holds which side, so this rests on NET_ASSUMES, and the
//                answer carries those words in the same block
//   flow         what takers bought and sold in the window, from Deribit's trades, which name the aggressor. It assumes
//                only that the dealer was on the other side of him (FLOW_ASSUMES)
//
// Deribit only: OKX, Bybit and the ETF options are not in it.
import { getJson, settle, type Fetch } from "../http.ts";
import { DERIBIT_OI_DELAY_MS } from "../sources/venues.ts";
import { round } from "../stats.ts";
import { TF_HOURS, type Timeframe } from "../timeframe.ts";

const BASE = "https://www.deribit.com/api/v2/public";
const H = 3_600_000, D = 24 * H, YEAR = 365 * D;

/** Days of expiries a chart reads, and the hours of trades its flow covers. */
export const REACH: Record<Timeframe, { days: number; flowH: number }> = {
  "15m": { days: 1, flowH: 4 },
  "1h": { days: 2, flowH: 4 },
  "4h": { days: 10, flowH: 24 },
  "1d": { days: 45, flowH: 24 },
  "1w": { days: 400, flowH: 24 },
};
export const NET_ASSUMES = "dealers are long every call and short every put (customers sell calls and buy puts). Open interest doesn't show who holds which side: if customers bought the calls, the sign is wrong";
export const FLOW_ASSUMES = "the dealer is the other side of each taker. Opening and closing trades look the same";
/** Deribit's books: the coin-settled ones, and the USDC book that holds every coin's linear options. */
const BOOKS = ["BTC", "ETH", "USDC"] as const;
/** Gamma of an option minutes from expiry runs to infinity at its strike; none is read closer than this. */
const MIN_T = H / YEAR;
const PAGE = 1000, PAGES = 15;
/** The net is worked out again at prices this far either side, to find where it changes sign. */
const FLIP = { range: 0.25, steps: 100 };
const TOP = 3;
export const OPTIONS_EVERY_MS = 5 * 60_000;

export interface Contract { coin: string; exp: number; k: number; call: boolean }
export interface OptionRow extends Contract { oi: number; iv: number; fwd: number }
export interface OptionTrade extends Contract { t: number; buy: boolean; amount: number; iv: number }

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
/** "BTC-29JAN27-50000-C", "XRP_USDC-1JAN27-0d74-P". Null for anything else. Expiries are at 08:00 UTC. */
export function contractOf(name: string): Contract | null {
  const m = /^([A-Z0-9]+)(?:_USDC)?-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:d\d+)?)-([CP])$/.exec(name);
  const month = m ? MONTHS.indexOf(m[3]!) : -1;
  if (!m || month < 0) return null;
  return { coin: m[1]!, exp: Date.UTC(2000 + Number(m[4]), month, Number(m[2]), 8), k: Number(m[5]!.replace("d", ".")), call: m[6] === "C" };
}

const pdf = (x: number) => Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI);
const cdf = (x: number) => {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const p = pdf(x) * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
};
/** Black-76, no rate. `iv` in vol points, `t` in years. Gamma is per coin for a one dollar move. */
export function greeks(fwd: number, k: number, iv: number, t: number, call: boolean): { gamma: number; delta: number } {
  const y = Math.max(t, MIN_T), s = (iv / 100) * Math.sqrt(y), d1 = Math.log(fwd / k) / s + s / 2;
  return { gamma: pdf(d1) / (fwd * s), delta: call ? cdf(d1) : cdf(d1) - 1 };
}
/** Dollars a delta hedger trades for a 1% move on `coins` of this option, with price at `px`. */
const perPct = (c: Contract & { iv: number }, coins: number, fwd: number, now: number) => greeks(fwd, c.k, c.iv, (c.exp - now) / YEAR, c.call).gamma * coins * fwd * fwd * 0.01;

export interface OptionsView {
  /** Where price was when the board was read (Deribit's nearest forward). */
  px: number;
  expiries: number;
  /** The last expiry it counts. */
  until: string;
  oi_usd: number;
  put_call: number | null;
  /** Dollars all hedgers together trade for a 1% move, and the strikes that hold most of it. */
  gamma_usd_per_1pct: number;
  strikes: Array<{ px: number; share_pct: number; from_px_pct: number }>;
  dealers_assumed: { net_usd_per_1pct: number; flip_px: number | null; reads: string; /** What the window's trades say about the assumption; null without them. */ trades_say: string | null };
  /** Null when the trades could not be read. */
  flow: { hours: number; trades: number; calls_net_coins: number; puts_net_coins: number; dealer_gamma_change_usd_per_1pct: number } | null;
  /** The biggest expiry in reach. */
  biggest: { expires: string; oi_share_pct: number; max_pain: number; call_wall: number | null; put_wall: number | null; atm_iv: number | null; skew_25d: number | null };
}

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
const sig = (x: number) => Number(x.toPrecision(5));
const usd = (x: number) => Math.round(x / 1000) * 1000;

/** Where the net changes sign, nearest to price: every contract at its own IV, price moved. Null inside the range. */
function flipOf(rows: readonly OptionRow[], px: number, now: number): number | null {
  const net = (at: number) => sum(rows.map((r) => (r.call ? 1 : -1) * perPct(r, r.oi, (r.fwd / px) * at, now)));
  const at = (i: number) => px * (1 + (i / FLIP.steps) * FLIP.range);
  const hits: number[] = [];
  let was = net(at(-FLIP.steps));
  for (let i = 1 - FLIP.steps; i <= FLIP.steps; i++) {
    const v = net(at(i));
    if (was * v < 0) hits.push(at(i - 1) + (at(i) - at(i - 1)) * (Math.abs(was) / (Math.abs(was) + Math.abs(v))));
    was = v;
  }
  return hits.sort((a, b) => Math.abs(a - px) - Math.abs(b - px))[0] ?? null;
}

/** The assumption against what customers just did: it needs them to sell calls and buy puts. */
function saysOf(f: { trades: number; calls_net_coins: number; puts_net_coins: number }): string {
  if (!f.trades) return "no trades in the window";
  const calls = f.calls_net_coins < 0, puts = f.puts_net_coins > 0;
  return `customers ${calls ? "sold" : "bought"} calls and ${puts ? "bought" : "sold"} puts on balance: ${calls && puts ? "as assumed" : calls || puts ? `the ${calls ? "put" : "call"} half goes against the assumption` : "the opposite of the assumption"}`;
}

const by = <T, K>(xs: readonly T[], key: (x: T) => K): Map<K, T[]> => {
  const m = new Map<K, T[]>();
  for (const x of xs) m.set(key(x), [...(m.get(key(x)) ?? []), x]);
  return m;
};

function biggestOf(rows: readonly OptionRow[], px: number, now: number): OptionsView["biggest"] {
  const size = (r: readonly OptionRow[]) => sum(r.map((x) => x.oi));
  const [exp, mine] = [...by(rows, (r) => r.exp)].sort((a, b) => size(b[1]) - size(a[1]))[0]!;
  const pain = (x: number) => sum(mine.map((r) => r.oi * Math.max(0, r.call ? x - r.k : r.k - x)));
  const wall = (call: boolean) => mine.filter((r) => r.call === call && r.oi > 0 && (call ? r.k > px : r.k < px)).sort((a, b) => b.oi - a.oi)[0]?.k ?? null;
  const delta = (r: OptionRow) => greeks(r.fwd, r.k, r.iv, (exp - now) / YEAR, r.call).delta;
  // The contract nearest the delta asked for; none within 0.1 of it is no reading.
  const near = (call: boolean, to: number) => mine.filter((r) => r.call === call).map((r) => ({ r, off: Math.abs(delta(r) - to) })).filter((x) => x.off <= 0.1).sort((a, b) => a.off - b.off)[0]?.r.iv ?? null;
  const put = near(false, -0.25), call = near(true, 0.25), atm = [...mine].sort((a, b) => Math.abs(a.k - a.fwd) - Math.abs(b.k - b.fwd))[0]!;
  return {
    expires: new Date(exp).toISOString(), oi_share_pct: Math.round((size(mine) / size(rows)) * 100), max_pain: [...new Set(mine.map((r) => r.k))].sort((a, b) => pain(a) - pain(b))[0]!,
    call_wall: wall(true), put_wall: wall(false), atm_iv: Math.abs(atm.k / atm.fwd - 1) <= 0.1 ? round(atm.iv, 1) : null, skew_25d: put != null && call != null ? round(put - call, 1) : null,
  };
}

/** One coin on one chart. Null when no open interest expires in its reach. Pure. */
export function optionsView(tf: Timeframe, coin: string, board: readonly OptionRow[], trades: readonly OptionTrade[] | null, now: number): OptionsView | null {
  const { days, flowH } = REACH[tf], end = now + days * D, inReach = (x: Contract) => x.coin === coin && x.exp > now && x.exp <= end;
  const rows = board.filter((r) => inReach(r) && r.oi > 0 && r.iv > 0 && r.fwd > 0);
  if (!rows.length) return null;
  const px = board.filter((r) => r.coin === coin && r.exp > now && r.fwd > 0).sort((a, b) => a.exp - b.exp)[0]!.fwd;
  const g = rows.map((r) => ({ r, usd: perPct(r, r.oi, r.fwd, now) })), gross = sum(g.map((x) => x.usd));
  const strikes = [...by(g, (x) => x.r.k)].map(([k, xs]) => ({ k, usd: sum(xs.map((x) => x.usd)) })).sort((a, b) => b.usd - a.usd).slice(0, TOP);
  const net = sum(g.map((x) => (x.r.call ? x.usd : -x.usd))), flip = flipOf(rows, px, now);
  const calls = sum(rows.filter((r) => r.call).map((r) => r.oi)), puts = sum(rows.filter((r) => !r.call).map((r) => r.oi));
  const mine = trades?.filter((t) => inReach(t) && t.t > now - flowH * H && t.iv > 0) ?? null;
  const signed = (t: OptionTrade) => (t.buy ? t.amount : -t.amount);
  // A customer who buys an option leaves the dealer short its gamma, call or put.
  const flow = mine && {
    hours: flowH, trades: mine.length, calls_net_coins: round(sum(mine.filter((t) => t.call).map(signed)), 1), puts_net_coins: round(sum(mine.filter((t) => !t.call).map(signed)), 1),
    dealer_gamma_change_usd_per_1pct: usd(-sum(mine.map((t) => perPct(t, signed(t), px, now)))),
  };
  return {
    px: sig(px), expiries: new Set(rows.map((r) => r.exp)).size, until: new Date(Math.max(...rows.map((r) => r.exp))).toISOString(),
    oi_usd: usd((calls + puts) * px), put_call: calls ? round(puts / calls, 2) : null,
    gamma_usd_per_1pct: usd(gross),
    strikes: strikes.map((s) => ({ px: s.k, share_pct: gross ? Math.round((s.usd / gross) * 100) : 0, from_px_pct: round((s.k / px - 1) * 100, 1) })),
    dealers_assumed: {
      net_usd_per_1pct: usd(net), flip_px: flip == null ? null : sig(flip),
      reads: net >= 0 ? "long gamma: their hedging sells rises and buys dips, which dampens moves" : "short gamma: their hedging buys rises and sells dips, which feeds moves",
      trades_say: flow && saysOf(flow),
    },
    flow,
    biggest: biggestOf(rows, px, now),
  };
}

// ----------------------------------------------------------------------------------------------------------- the reads

const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);

async function readBook(book: string, f: Fetch): Promise<OptionRow[]> {
  const j = await getJson<{ result?: Array<Record<string, unknown>> }>(`${BASE}/get_book_summary_by_currency?currency=${book}&kind=option`, {}, f);
  if (!j.result?.length) throw new Error("no contracts");
  return j.result.flatMap((r) => {
    const c = contractOf(String(r.instrument_name));
    return c ? [{ ...c, oi: num(r.open_interest), iv: num(r.mark_iv), fwd: num(r.underlying_price) }] : [];
  });
}

/** A day of trades, newest first a page at a time. Throws when there are more than PAGES hold: half a day read as a whole
 * one would be a wrong number. */
async function readTrades(book: string, now: number, f: Fetch): Promise<OptionTrade[]> {
  const out = new Map<string, OptionTrade>();
  let end = now;
  for (let p = 0; p < PAGES; p++) {
    const j = await getJson<{ result?: { trades?: Array<Record<string, unknown>>; has_more?: boolean } }>(`${BASE}/get_last_trades_by_currency_and_time?currency=${book}&kind=option&start_timestamp=${now - D}&end_timestamp=${end}&count=${PAGE}&sorting=desc`, {}, f);
    const rows = j.result?.trades;
    if (!rows) throw new Error("no trades in the reply");
    for (const r of rows) {
      const c = contractOf(String(r.instrument_name));
      if (c) out.set(String(r.trade_id), { ...c, t: num(r.timestamp), buy: r.direction === "buy", amount: num(r.amount), iv: num(r.iv) });
    }
    if (!j.result!.has_more || !rows.length) return [...out.values()];
    // A page can end inside a millisecond: read that one again, unless the whole page was one.
    const last = num(rows.at(-1)!.timestamp);
    end = last < end ? last : end - 1;
  }
  throw new Error(`over ${PAGES * PAGE} trades in a day`);
}

export interface OptionsBoard { at: number; rows: OptionRow[]; trades: OptionTrade[]; /** Coins whose trades were not all read. */ noFlow: string[]; gaps: string[] }

// One board per fetch function: the four chart packets and the checker's ask within minutes of each other.
const boards = new WeakMap<Fetch, { at: number; read: Promise<OptionsBoard> }>();

/** The board and a day of trades, shared for OPTIONS_EVERY_MS. Never throws: what failed is under `gaps`. */
export function optionsBoard(f: Fetch, now: number): Promise<OptionsBoard> {
  const kept = boards.get(f);
  if (kept && now >= kept.at && now - kept.at < OPTIONS_EVERY_MS) return kept.read;
  const read = (async () => {
    const got = await Promise.all(BOOKS.map(async (b) => ({ b, book: await settle(readBook(b, f)), trades: await settle(readTrades(b, now, f)) })));
    const gaps = got.flatMap((g) => [...(g.book.ok ? [] : [`the ${g.b} board: ${g.book.error}`]), ...(g.trades.ok ? [] : [`the ${g.b} trades: ${g.trades.error}`])]);
    const rows = got.flatMap((g) => (g.book.ok ? g.book.value : [])), trades = got.flatMap((g) => (g.trades.ok ? g.trades.value : []));
    // BTC and ETH sit in two books: with either one's trades missing, their flow is not whole.
    const noFlow = got.flatMap((g) => (g.trades.ok ? [] : g.b === "USDC" ? [...new Set(rows.map((r) => r.coin))] : [g.b]));
    if (gaps.length) boards.delete(f);
    return { at: now, rows, trades, noFlow, gaps };
  })();
  boards.set(f, { at: now, read });
  return read;
}

export interface ChartOptions { at: string; /** When the open interest is from: Deribit publishes it 8 hours late. */ oi_at: string; source: "Deribit"; assumes: { dealers: string; flow: string }; coins: Record<string, OptionsView>; gaps: string[] }

/** One chart's options for the coins asked, or for every coin Deribit lists. */
export function chartOptions(b: OptionsBoard, tf: Timeframe, coins?: readonly string[]): ChartOptions {
  const out: Record<string, OptionsView> = {};
  // A coin whose own board failed but shows in the USDC book would be read at a tenth of its size.
  const short = (c: string) => b.gaps.some((g) => g.startsWith(`the ${c} board`) || (g.startsWith("the USDC board") && (c === "BTC" || c === "ETH")));
  for (const c of coins ?? [...new Set(b.rows.map((r) => r.coin))]) {
    const v = short(c) ? null : optionsView(tf, c, b.rows, b.noFlow.includes(c) ? null : b.trades, b.at);
    if (v) out[c] = v;
  }
  return { at: new Date(b.at).toISOString(), oi_at: new Date(b.at - DERIBIT_OI_DELAY_MS).toISOString(), source: "Deribit", assumes: { dealers: NET_ASSUMES, flow: FLOW_ASSUMES }, coins: out, gaps: b.gaps };
}

/** The charts an agent may ask for. */
export const isChart = (x: unknown): x is Timeframe => typeof x === "string" && Object.hasOwn(TF_HOURS, x);
