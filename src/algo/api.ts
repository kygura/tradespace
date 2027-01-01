// The algo tools of the agent API: start one, follow them, pause, resume and cancel, and set the exits of an open position.
// An entry goes to the execution engine as any order does (src/core/ladder.ts), which sizes and checks the whole of it per
// account; the runner (src/algo/run.ts) works it. An exit only ever takes off what is held.
import { proprAlgoEntry, type LadderAnswer } from "../core/ladder.ts";
import { Refused, agentId, liveGate, modeGate, reduceLock, resolveReduce, snapshot, sym, type TradeCtx } from "../core/propr.ts";
import { InputError, parseDryRun } from "../core/risk.ts";
import { isOpen, reduces, restingGroups } from "../exec/match.ts";
import { roundPx } from "../exec/guards.ts";
import type { ProprOrderRequest } from "../exec/propr.ts";
import { notTaken, statusOf, submitReduce } from "../orders/send.ts";
import { floorQty } from "../orders/sizing.ts";
import { paperCtx } from "../paper/index.ts";
import { hlBook, hlCandles, hlContexts } from "../sources/hyperliquid.ts";
import { freshAlgo, MIN_ORDER_USD } from "./new.ts";
import { ALGO_TYPES, trailPx, type AlgoSpec, type AlgoType } from "./plan.ts";
import { activeAlgos, addAlgo, endedAlgos, runnerAlive, wish, type Algo, type Ended } from "./store.ts";
import { VOLUME_WEEKS, volumeWeights } from "./volume.ts";

type Raw = Record<string, unknown>;
const DAY = 1440;
const none = (v: unknown) => v == null || v === "";
const nowOf = (c: TradeCtx) => (c.now ?? Date.now)();

/** A number within bounds, or undefined when it was left out. */
function within(raw: Raw, k: string, lo: number, hi: number, whole = false): number | undefined {
  if (none(raw[k])) return undefined;
  const v = Number(raw[k]);
  if (!(v >= lo && v <= hi) || (whole && !Number.isInteger(v))) throw new InputError(`${k}: ${whole ? "a whole number " : ""}${lo} to ${hi}`);
  return v;
}
const price = (raw: Raw, k: string): number | undefined => {
  if (none(raw[k])) return undefined;
  const v = Number(raw[k]);
  if (!(v > 0) || !Number.isFinite(v)) throw new InputError(`${k}: a price above 0`);
  return v;
};

/** Which fields each type takes, so a field that would be ignored is an error instead. */
const TAKES: Record<AlgoType, string[]> = {
  market: ["limit"], limit: ["limit", "minutes"], twap: ["limit", "minutes", "randomize"], chase_twap: ["limit", "minutes", "randomize"], vwap: ["limit", "minutes", "randomize"],
  pov: ["limit", "minutes", "rate"], chase: ["limit", "minutes"], iceberg: ["limit", "minutes", "clips", "randomize"], swarm: ["limit", "minutes", "clips", "aggression", "randomize"],
};
const FIELDS = ["limit", "minutes", "randomize", "rate", "clips", "aggression"];
/** What a trigger may start. */
const TRIGGERED: AlgoType[] = ["market", "limit", "twap", "chase_twap"];

export function parseSpec(raw: Raw, reduce: boolean): AlgoSpec {
  const type = raw.type as AlgoType;
  if (!ALGO_TYPES.includes(type)) throw new InputError(`type: one of ${ALGO_TYPES.join(", ")}`);
  const extra = FIELDS.filter((k) => !none(raw[k]) && !TAKES[type].includes(k));
  if (extra.length) throw new InputError(`${extra.join(", ")}: not for ${type}`);
  const trig = price(raw, "trigger_price");
  if (!reduce && (type === "market" || type === "limit") && trig == null) throw new InputError(`a plain ${type} order is propr_place_order's: here it needs a trigger_price`);
  const may = reduce ? [...TRIGGERED, "chase"] : TRIGGERED;
  if (trig != null && !may.includes(type)) throw new InputError(`trigger_price: it can start ${may.join(", ")}`);
  const s: AlgoSpec = { type };
  const limit = price(raw, "limit");
  if (limit != null) s.limit = limit;
  if ((type === "limit" || type === "iceberg") && limit == null) throw new InputError(`limit: ${type} needs a price`);
  const minutes = within(raw, "minutes", type === "vwap" ? 180 : reduce ? 1 : 5, DAY);
  if (minutes != null) s.minutes = minutes;
  else if (type === "vwap") s.minutes = 720;
  else if (type === "twap" || type === "chase_twap") throw new InputError(`minutes: how long the ${type} runs`);
  if (raw.randomize === true) s.randomize = true;
  else if (!none(raw.randomize) && raw.randomize !== false) throw new InputError("randomize: true or false");
  if (type === "pov") s.rate = within(raw, "rate", 1, 30) ?? 5;
  if (type === "iceberg" || type === "swarm") {
    const clips = within(raw, "clips", type === "iceberg" ? 10 : 2, 200, true);
    if (clips == null) throw new InputError("clips: how many parts the size is split into");
    s.clips = clips;
  }
  if (type === "swarm") s.aggression = within(raw, "aggression", 1, 5, true) ?? 3;
  return s;
}

/** How the trade is worked, in one line. */
export const inWords = (s: AlgoSpec): string =>
  [
    `Algo: ${s.type}`, s.minutes != null ? `over ${s.minutes}m` : "", s.rate != null ? `${s.rate}% of volume` : "", s.clips != null ? `${s.clips} clips` : "", s.limit != null ? `limit ${s.limit}` : "",
    s.trigger ? `once the price is ${s.trigger.above ? "at or over" : "at or under"} ${s.trigger.px}` : "",
    s.trail ? `${s.trail.pct != null ? `${s.trail.pct}%` : `$${s.trail.usd}`} behind the best price since it was set` : "",
  ].filter(Boolean).join(", ");

/** The market facts an algo needs before it starts: the trigger's side, and a VWAP's schedule. */
async function complete(ctx: TradeCtx, s: AlgoSpec, coin: string, trigger: number | undefined, when: unknown): Promise<AlgoSpec> {
  if (!none(when) && when !== "above" && when !== "below") throw new InputError("trigger_when: above or below");
  if (!none(when) && trigger == null) throw new InputError("trigger_when: only with trigger_price");
  const f = ctx.fetch ?? fetch;
  const now = nowOf(ctx);
  const out = { ...s };
  if (trigger != null) {
    const b = await hlBook(coin, f);
    if (!b.bids[0] || !b.asks[0]) throw new Refused(`${coin} has no two-sided book now`);
    out.trigger = { px: trigger, above: trigger >= (b.bids[0].px + b.asks[0].px) / 2 };
    // Without this a level the price has already passed would be waited for from the other side.
    if (!none(when) && (when === "above") !== out.trigger.above) throw new Refused(`${coin} is already ${when} ${trigger}: nothing to wait for`);
  }
  if (s.type === "vwap") {
    const bars = await hlCandles(coin, "30m", VOLUME_WEEKS * 7 * 24, f, now);
    try {
      out.weights = volumeWeights(bars, now, s.minutes!);
    } catch (e) {
      throw new Refused(e instanceof Error ? e.message : String(e));
    }
  }
  return out;
}

async function needRunner(ctx: TradeCtx, dry: boolean) {
  if (!dry && !(await runnerAlive(ctx))) throw new Refused("the algo loop is not running on the server (SERVER_LOOPS must include algos): nothing started");
}

// ---------- start ----------

export async function placeAlgo(ctx: TradeCtx, raw: Raw): Promise<LadderAnswer | Record<string, unknown>> {
  const reduce = raw.reduce_only === true;
  const dry = parseDryRun(raw.dry_run);
  const s = parseSpec(raw, reduce);
  const symbol = sym(raw.symbol);
  if (reduce) {
    const mixed = ["total_risk_usd", "risk_pct", "stop", "targets", "leverage", "accounts"].filter((k) => raw[k] != null);
    if (mixed.length) throw new InputError(`${mixed.join(", ")}: not for reduce_only (use account, and percent or quantity)`);
    return placeExit(ctx, raw, symbol, await complete(ctx, s, symbol, price(raw, "trigger_price"), raw.trigger_when), dry);
  }
  const wrong = ["percent", "quantity", "account"].filter((k) => raw[k] != null);
  if (wrong.length) throw new InputError(`${wrong.join(", ")}: only with reduce_only (an entry is sized from its risk, and takes accounts)`);
  const stop = Number(raw.stop);
  if (s.limit != null && stop > 0 && (raw.side === "long" ? s.limit <= stop : s.limit >= stop)) throw new InputError("limit: on the wrong side of the stop");
  await needRunner(ctx, dry);
  const spec = await complete(ctx, s, symbol, price(raw, "trigger_price"), raw.trigger_when);
  // The reason is what the owner reads before approving: it says how the trade is worked.
  const why = typeof raw.reason === "string" && raw.reason.trim() ? `${inWords(spec)}. ${raw.reason.trim()}` : raw.reason;
  return proprAlgoEntry(ctx, { ...raw, symbol, reason: why }, spec);
}

/** The position an exit works on, on the one account the call names. */
async function held(ctx: TradeCtx, raw: Raw, symbol: string, dry: boolean, what: string) {
  liveGate(ctx, dry);
  const { a, c, conn } = await resolveReduce(ctx, raw.account, what);
  if (!dry) await modeGate(c, a, "close");
  const side = raw.side === "long" || raw.side === "short" ? raw.side : null;
  const read = async () => {
    const s = await snapshot(c, conn, nowOf(c), a.proprAccountId!, true);
    const ps = s.positions.filter((p) => p.coin === symbol && (!side || p.side === side));
    if (!ps.length) throw new InputError(`no open ${symbol}${side ? ` ${side}` : ""} position on ${a.id}`);
    if (ps.length > 1) throw new InputError(`${symbol} has a long and a short open: give side`);
    return { s, p: ps[0]! };
  };
  const dec = (await hlContexts(ctx.fetch ?? fetch)).find((x) => x.coin.toUpperCase() === symbol)?.szDecimals;
  if (dec == null) throw new Refused(`${symbol} is not a Hyperliquid perp`);
  return { conn, a, c, read, dec };
}

/** How much of the position: quantity, or percent (all of it by default). */
function part(raw: Raw, whole: number, dec: number): number {
  if (!none(raw.quantity) && !none(raw.percent)) throw new InputError("give quantity or percent, not both");
  if (!none(raw.quantity)) {
    const q = Number(raw.quantity);
    if (!(q > 0)) throw new InputError("quantity: above 0");
    if (q > whole * 1.000001) throw new InputError(`quantity: the position is ${whole}`);
    return floorQty(Math.min(q, whole), dec);
  }
  const pct = none(raw.percent) ? 100 : Number(raw.percent);
  if (!(pct > 0 && pct <= 100)) throw new InputError("percent: above 0, up to 100");
  return pct === 100 ? whole : floorQty((whole * pct) / 100, dec);
}

async function placeExit(ctx: TradeCtx, raw: Raw, symbol: string, spec: AlgoSpec, dry: boolean): Promise<Record<string, unknown>> {
  const h = await held(ctx, raw, symbol, dry, "exit");
  const { p } = await h.read();
  const qty = part(raw, p.qty, h.dec);
  const b = await hlBook(symbol, ctx.fetch ?? fetch);
  const mid = ((b.bids[0]?.px ?? NaN) + (b.asks[0]?.px ?? NaN)) / 2;
  if (!(qty * mid >= MIN_ORDER_USD)) throw new InputError(`${qty} ${symbol} is under the minimum order ($${MIN_ORDER_USD})`);
  const a = freshAlgo(
    { accountId: h.a.id, proprId: h.a.proprAccountId!, coin: symbol, side: p.side, reduce: true, spec, qty, by: { keyId: ctx.caller.keyId, name: ctx.caller.name }, szDecimals: h.dec, ...(spec.trail ? { peak: mid } : {}) },
    nowOf(ctx),
  );
  if (dry) return { status: "dry_run", desk_account: h.a.id, position: { side: p.side, qty: p.qty }, algo: algoView(a) };
  await needRunner(ctx, dry);
  await addAlgo(h.c.kv, a).catch((e) => {
    throw new Refused(e instanceof Error ? e.message : String(e));
  });
  return { status: "started", desk_account: h.a.id, algo_id: a.id, algo: algoView(a) };
}

/** A stop that follows the best price since it was set, and only tightens. */
export async function trailingStop(ctx: TradeCtx, raw: Raw) {
  const pct = within(raw, "trail_percent", 0.05, 99.9);
  const usd = price(raw, "trail_usd");
  if ((pct == null) === (usd == null)) throw new InputError("give trail_percent or trail_usd");
  const type = none(raw.exit) ? "market" : raw.exit;
  if (type !== "market" && type !== "chase") throw new InputError("exit: market or chase");
  return placeExit(ctx, { ...raw, percent: undefined, quantity: undefined }, sym(raw.symbol), { type, trail: pct != null ? { pct } : { usd: usd! } }, parseDryRun(raw.dry_run));
}

// ---------- follow and steer ----------

const r8 = (x: number) => Math.round(x * 1e8) / 1e8;
export function algoView(a: Algo | Ended): Record<string, unknown> {
  const { weights: _w, ...spec } = a.spec;
  const live = a.live.filter((c) => c.rest && c.orderId);
  return {
    id: a.id, account: a.accountId, symbol: a.coin, side: a.side, reduce_only: a.reduce, ...spec, status: "outcome" in a ? a.outcome : a.status, ...("want" in a && a.want ? { asked_to: a.want } : {}), note: a.note, quantity: a.qty, filled: a.filled,
    filled_pct: a.qty ? Math.round((a.filled / a.qty) * 1000) / 10 : 0, average_price: a.filled ? r8(a.cost / a.filled) : null, orders_sent: a.n, ...(a.decision ? { stop: a.decision.stop, targets: a.decision.targets, risk_usd: a.decision.riskUsd } : {}),
    ...(a.spec.trail && a.peak != null ? { best_price: a.peak, triggers_at: r8(trailPx(a.spec.trail, a.peak, a.side === "long")) } : {}), ...(live.length ? { resting: live.map((c) => ({ order_id: c.orderId, price: c.px, quantity: c.qty, filled: c.filled })) } : {}),
    started_by: a.by.name, created_at: new Date(a.createdAt).toISOString(), updated_at: new Date(a.updatedAt).toISOString(), ...("endedAt" in a ? { ended_at: new Date(a.endedAt).toISOString() } : {}),
  };
}

export async function listAlgos(ctx: TradeCtx, raw: Raw) {
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const [active, done] = [await activeAlgos(ctx.kv), await endedAlgos(ctx.kv, 100)];
  const mine = (a: Algo) => (!id || a.id === id) && (none(raw.symbol) || a.coin === sym(raw.symbol)) && (none(raw.account) || a.accountId === raw.account);
  const live = active.filter(mine);
  // One that is being written off is for a moment in both lists.
  const ended = done.filter((a) => mine(a) && !live.some((x) => x.id === a.id));
  if (id && !live.length && !ended.length) throw new InputError(`no algo ${id} here (a paper one needs account: paper)`);
  return { runner: (await runnerAlive(ctx)) ? "running" : "not running", active: live.map(algoView), ended: ended.slice(0, id ? 1 : 20).map(algoView) };
}

/** Pause, resume or cancel one, on whichever side (real or paper) it runs. The runner acts on it within seconds. */
export async function steerAlgo(ctx: TradeCtx, raw: Raw) {
  const id = String(raw.id ?? "").trim();
  const act = raw.action;
  if (act !== "pause" && act !== "resume" && act !== "cancel") throw new InputError("action: pause, resume or cancel");
  for (const c of ctx.paper ? [ctx] : [ctx, paperCtx(ctx)]) {
    if (!(await wish(c.kv, id, act === "resume" ? "run" : act, act === "cancel" ? `cancelled by ${ctx.caller.name}` : undefined))) continue;
    const alive = await runnerAlive(c);
    return { status: "asked", id, action: act, ...(c.paper ? { paper: true } : {}), note: alive ? "the runner acts on it within seconds; propr_algos shows it" : "the algo loop is not running: it acts on this when it is back, and until then an order it left resting stays (propr_cancel takes it off)" };
  }
  throw new InputError(`no running algo ${id}`);
}

// ---------- the exits of an open position ----------

/** Set or move the stop and the take-profit of a position. Over the whole position they replace what is there; over a part
 * they are added. The new order always works before an old one goes, and a stop never adds to what the position can lose. */
export async function setExits(ctx: TradeCtx, raw: Raw) {
  const symbol = sym(raw.symbol);
  const dry = parseDryRun(raw.dry_run);
  const stop = price(raw, "stop");
  const tp = price(raw, "take_profit");
  if (stop == null && tp == null) throw new InputError("give stop, take_profit or both");
  const h = await held(ctx, raw, symbol, dry, "change of exits");
  const work = async () => {
    const { s, p } = await h.read();
    const long = p.side === "long";
    const qty = part(raw, p.qty, h.dec);
    const all = qty >= p.qty * 0.999;
    const b = await hlBook(symbol, ctx.fetch ?? fetch);
    const bid = b.bids[0]?.px, ask = b.asks[0]?.px;
    if (!(bid && ask)) throw new Refused(`${symbol} has no two-sided book now`);
    const groups = restingGroups(s.orders);
    const mine = s.orders.filter((o) => isOpen(o) && reduces(o, p) && !groups.has(o.orderGroupId as never));
    const trig = (o: Record<string, unknown>) => Number(o.triggerPrice);
    const stops = mine.filter((o) => String(o.type).startsWith("stop"));
    const targets = mine.filter((o) => String(o.type).startsWith("take_profit"));
    const make: ProprOrderRequest[] = [];
    const drop: string[] = [];
    const now = nowOf(ctx);
    const used = new Set(s.orders.map((o) => String(o.intentId)));
    const add = (type: "stop_market" | "take_profit_market", px: number) => {
      let k = 0;
      const id = () => agentId(now, `${h.a.proprAccountId}:exit:${symbol}:${p.side}:${px}:${k}`, 0, type === "stop_market" ? "stop" : "tp");
      while (used.has(id())) k++;
      make.push({
        accountId: h.a.proprAccountId!, intentId: id(), exchange: "hyperliquid", type, side: long ? "sell" : "buy", positionSide: p.side, productType: "perp", timeInForce: "GTC", asset: symbol, base: symbol, quote: "USDC",
        quantity: String(qty), triggerPrice: String(roundPx(px, h.dec)), reduceOnly: true, closePosition: false,
      });
    };
    if (stop != null) {
      if (long ? stop >= bid : stop <= ask) throw new InputError(`stop: the price is already past it (${long ? bid : ask})`);
      const size = (o: Record<string, unknown>) => (o.closePosition === true || !(Number(o.quantity) > 0) ? p.qty : Number(o.quantity));
      // What the position loses at its stops now, tightest first; anything they leave bare could lose without end.
      let left = p.qty;
      let loss = 0;
      for (const o of [...stops].sort((x, y) => (long ? trig(y) - trig(x) : trig(x) - trig(y)))) {
        const q = Math.min(left, size(o));
        loss += q * (long ? p.entry - trig(o) : trig(o) - p.entry);
        left -= q;
      }
      const bare = left > p.qty * 0.001;
      const worst = stops.length ? (long ? Math.min(...stops.map(trig)) : Math.max(...stops.map(trig))) : null;
      // Judged on the part that has a stop: a bare rest is no licence to loosen it.
      if (all && worst != null && (p.qty - left) * (long ? p.entry - stop : stop - p.entry) > loss + Math.abs(loss) * 1e-6 + 1e-6) throw new Refused(`the stops there now lose less than one at ${stop} would (the loosest is at ${worst}): a stop only tightens${bare ? `. ${floorQty(left, h.dec)} has no stop of its own: give that as quantity to cover it` : ""}`);
      if (!all && !bare && worst != null && (long ? stop < worst : stop > worst)) throw new Refused(`the position is stopped at ${worst} already: a stop for a part must be tighter`);
      add("stop_market", stop);
      if (all) drop.push(...stops.map((o) => String(o.orderId)));
    }
    if (tp != null) {
      if (long ? tp <= ask : tp >= bid) throw new InputError(`take_profit: the price is already past it (${long ? ask : bid})`);
      add("take_profit_market", tp);
      if (all) drop.push(...targets.map((o) => String(o.orderId)));
    }
    if (dry) return { status: "dry_run", position: { side: p.side, qty: p.qty, entry: p.entry }, requests: make, would_cancel: drop };
    const placed: string[] = [];
    for (const req of make) {
      const r = await submitReduce(h.conn.client!, h.a.proprAccountId!, { orders: [req] });
      const st = statusOf(r, req.intentId);
      if (st == null || notTaken(st)) throw new Error(`the ${req.type} at ${req.triggerPrice} was not taken (${st ?? "no answer"}); ${placed.length ? `placed before it: ${placed.join(", ")}; ` : ""}the exits there before still stand`);
      placed.push(String(r.rows.find((x) => x.intentId === req.intentId)?.orderId ?? r.rows[0]?.orderId));
    }
    const cancelled: string[] = [];
    const failed: string[] = [];
    for (const id of drop) await h.conn.client!.cancelOrder(h.a.proprAccountId!, id).then(() => cancelled.push(id), () => failed.push(id));
    return { status: failed.length ? "partial" : "set", order_ids: placed, cancelled, ...(failed.length ? { not_cancelled: failed } : {}) };
  };
  return { ...(await (dry ? work() : reduceLock(h.c, work, h.a.proprAccountId!))), desk_account: h.a.id };
}
