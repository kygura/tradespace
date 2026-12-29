// Turns a sentence that was read (src/say/grammar.ts) into the one tool call it means, with the market and the account as
// they are now: which position, where "under the biggest liquidation cluster" is, how much may be lost at the stop for the
// size that was asked. It reads and works out; it sends nothing. The call it returns goes through the tool of that name
// like any other, with every check, limit and mode that holds there.
import type { TradeCtx } from "../core/propr.ts";
import { Refused, proprAccount, proprPositions } from "../core/propr.ts";
import { InputError } from "../core/risk.ts";
import { roundPx } from "../exec/guards.ts";
import { floorQty } from "../orders/sizing.ts";
import { PLATFORM_FEE } from "../journal/firms.ts";
import { clearOf, edgeOf, mapMaxAge, readMarket, type Zone } from "../market-read.ts";
import { hlCandles, hlContexts } from "../sources/hyperliquid.ts";
import { atr } from "../stats.ts";
import { liveLevel, refWords } from "../goals/plan.ts";
import { TF_HOURS } from "../timeframe.ts";
import type { Action, Close, Enter, Exits, How, Out, Side, StopSpec, Trail, Trigger, Work } from "./intent.ts";

export type Args = Record<string, unknown>;
export type Position = { position_id: string; symbol: string; side: Side; qty: number; entry: number; mark: number | null; stop: number | null };
type Market = { coin: string; mark: number; dec: number };
/** What the call needs that the sentence didn't say. */
export type Need = "stop" | "target" | "size";
export type Plan = {
  /** The whole order in one line, with the prices worked out. */
  words: string;
  notes: string[];
  tool: string;
  args: Args;
  /** The coins asked for, to compare with what the account may hold. */
  asked?: number;
  position?: Position;
};
export type Resolved = { ok: true; plan: Plan } | { ok: false; needs: Need[]; words: string; notes: string[]; problem: string };
/** What the caller adds beside the sentence, to fill in what it left out. */
export type Extra = { stop?: number; target?: number; risk_usd?: number; risk_pct?: number; reason?: string };

export const markets = async (ctx: TradeCtx): Promise<Market[]> => (await hlContexts(ctx.fetch ?? fetch)).map((x) => ({ coin: x.coin.toUpperCase(), mark: x.mark, dec: x.szDecimals ?? 0 }));

export const price = (x: number) => x.toLocaleString("en-US", { maximumSignificantDigits: 7 });
const amount = (x: number) => String(Number(x.toPrecision(8)));
const WORK: Record<Work, string> = { market: "at market", limit: "limit", twap: "TWAP", chase_twap: "chase TWAP", vwap: "VWAP", pov: "POV", chase: "chase", iceberg: "iceberg", swarm: "swarm" };
const howWords = (h: How) =>
  [
    h.work === "limit" ? `limit at ${price(h.limit!)}` : WORK[h.work], h.minutes != null ? `over ${h.minutes} min` : "", h.clips != null ? `in ${h.clips} parts` : "", h.rate != null ? `at ${h.rate}% of the volume` : "",
    h.limit != null && h.work !== "limit" ? `no worse than ${price(h.limit)}` : "", h.trigger ? `once the price is ${h.trigger.when === "above" ? "at or over" : h.trigger.when === "below" ? "at or under" : "at"} ${price(h.trigger.px)}` : "",
  ].filter(Boolean).join(", ");
const howArgs = (h: How): Args => ({ type: h.work, ...(h.minutes != null ? { minutes: h.minutes } : {}), ...(h.clips != null ? { clips: h.clips } : {}), ...(h.rate != null ? { rate: h.rate } : {}), ...(h.limit != null ? { limit: h.limit } : {}), ...(h.trigger ? { trigger_price: h.trigger.px, ...(h.trigger.when ? { trigger_when: h.trigger.when } : {}) } : {}) });

function checkTrigger(t: Trigger | undefined, m: Market) {
  if (t?.when && (t.when === "above" ? m.mark >= t.px : m.mark <= t.px)) throw new Refused(`${m.coin} is already ${t.when} ${price(t.px)} (${price(m.mark)} now): there is nothing to wait for.`);
}

/** The account a sentence is for: the one named, else the only one there is. */
export async function accountFor(ctx: TradeCtx, account: string | undefined): Promise<{ id: string; positions: Position[] }> {
  const r = (await proprPositions(ctx, account)) as { desk_account?: string; positions?: Position[]; accounts?: Array<{ desk_account: string; error?: string; positions?: Position[] }>; note?: string };
  const list = r.accounts ?? (r.desk_account ? [{ desk_account: r.desk_account, positions: r.positions ?? [] }] : []);
  if (!list.length) throw new Refused(r.note ?? "no active account");
  if (list.length > 1) throw new InputError(`account: which one? ${list.map((x) => x.desk_account).join(", ")}`);
  const one = list[0]!;
  if ("error" in one && one.error) throw new Error(one.error);
  return { id: one.desk_account, positions: one.positions ?? [] };
}

const nameOf = (p: Pick<Position, "symbol" | "side">) => `${p.symbol} ${p.side}`;
export function positionFor(a: { id: string; positions: Position[] }, x: Pick<Out, "coin" | "side">): Position {
  const hit = a.positions.filter((p) => (!x.coin || p.symbol === x.coin.toUpperCase()) && (!x.side || p.side === x.side));
  if (hit.length === 1) return hit[0]!;
  const what = [x.coin, x.side].filter(Boolean).join(" ");
  const open = a.positions.map(nameOf).join(", ");
  if (!hit.length) throw new Refused(`No ${what ? `${what} ` : ""}position is open on ${a.id}${open ? ` (open: ${open})` : ""}.`);
  throw new InputError(`Which position? ${hit.map(nameOf).join(" or ")}.`);
}

/** The price past the cluster the sentence means: beyond its far edge, and clear of any other cluster it would land in. */
async function pastCluster(ctx: TradeCtx, m: Market, side: Side, which: "biggest" | "nearest"): Promise<{ px: number; note: string }> {
  const now = (ctx.now ?? Date.now)();
  const [read, bars] = await Promise.all([readMarket(ctx.kv, m.coin, m.mark, now, mapMaxAge(ctx.env)), hlCandles(m.coin, "1h", 48, ctx.fetch ?? fetch, now).catch(() => [])]);
  const far = (z: Zone) => (side === "long" ? z.lo : z.hi);
  // A cluster the price is inside of has no room behind it that is still on this side of the price.
  const zones = read.zones[side].filter((z) => z.liq && (side === "long" ? far(z) < m.mark : far(z) > m.mark));
  if (!zones.length) throw new Refused(`There is no usable map of ${m.coin} ${side} liquidations now${read.gaps.length ? ` (${read.gaps.join("; ")})` : ""}. Give the stop as a price.`);
  if (which === "biggest" && zones.some((z) => z.liq!.usd == null)) throw new Refused(`The map of ${m.coin} liquidations has no sizes now, so the biggest isn't known. Give the stop as a price.`);
  const z = which === "biggest" ? zones.reduce((a, b) => (b.liq!.usd! > a.liq!.usd! ? b : a)) : zones[0]!;
  const edge = edgeOf(m.mark, atr(bars));
  const clear = clearOf(read, side, side === "long" ? z.lo - edge : z.hi + edge, edge);
  const age = Math.max(0, Math.round((now - Date.parse(z.liq!.at)) / 60_000));
  return {
    px: clear.px,
    note: `The ${which} cluster: ${z.name}, ${z.liq!.measured ? "measured" : "an estimate"} ${age} min ago.${clear.past.length ? ` The stop also clears ${clear.past.map((x) => x.name).join(", ")}.` : ""}`,
  };
}

/** A stop as a price. `from`: where the trade is entered, or the price now for one that is open. */
async function stopAt(ctx: TradeCtx, s: StopSpec, m: Market, side: Side, from: number, entry: number | null): Promise<{ px: number; note?: string }> {
  const right = side === "long" ? "below" : "above";
  if (s.dir && s.dir !== right && !(entry != null && ("at" in s || "pct" in s))) throw new InputError(`A ${side}'s stop goes ${right} the price, not ${s.dir}.`);
  if ("at" in s) return { px: s.at };
  if ("entry" in s) {
    if (entry == null) throw new InputError("Breakeven is for a position that is open: give this stop as a price or a %.");
    return { px: entry, note: "Breakeven is the entry price: the fees of both ends still come off." };
  }
  if ("live" in s || "atrs" in s) {
    const now = (ctx.now ?? Date.now)();
    const f = ctx.fetch ?? fetch;
    const [days, tf] = await Promise.all(["live" in s ? hlCandles(m.coin, "1h", 32 * 24, f, now) : [], hlCandles(m.coin, s.tf, 49 * TF_HOURS[s.tf], f, now)]);
    const one = atr(tf);
    if (!one) throw new Error(`the ${s.tf} candles of ${m.coin} could not be read`);
    const out = side === "long" ? -1 : 1;
    if ("atrs" in s) return { px: from + out * s.atrs * one, note: `${s.atrs} ATR of the ${s.tf} chart ${right} ${price(from)}.` };
    const level = liveLevel(s.live, days, now);
    if (level == null) throw new Error(`the ${m.coin} candles for ${refWords(s.live)} are not all there`);
    return { px: level + out * s.room * one, note: `${refWords(s.live)} is ${price(level)}${s.room ? `, with ${s.room} ATR of the ${s.tf} chart as room` : ""}.` };
  }
  if ("cluster" in s) return pastCluster(ctx, m, side, s.cluster);
  if (!(s.pct < 100)) throw new InputError("A stop is less than 100% away.");
  const base = s.of === "entry" && entry != null ? entry : from;
  return { px: base * (1 + (((s.dir ?? right) === "below" ? -1 : 1) * s.pct) / 100), note: `${s.pct}% ${s.dir ?? right} ${price(base)}${base === m.mark ? ", the price now" : ""}.` };
}

async function enter(ctx: TradeCtx, e: Enter, account: string, m: Market, text: string, x: Extra): Promise<Resolved> {
  const notes: string[] = [];
  checkTrigger(e.how.trigger, m);
  const ref = e.how.work === "limit" || e.how.work === "iceberg" ? e.how.limit! : (e.how.trigger?.px ?? m.mark);
  const spec: StopSpec | undefined = x.stop != null ? { at: x.stop } : e.stop;
  const stopped = spec ? await stopAt(ctx, spec, m, e.side, ref, null) : null;
  if (stopped?.note) notes.push(stopped.note);
  const stop = stopped ? roundPx(stopped.px, m.dec) : null;
  if (stop != null && (e.side === "long" ? stop >= ref : stop <= ref)) throw new InputError(`The stop ${price(stop)} is on the wrong side of the entry ${price(ref)} for a ${e.side}.`);
  const reach = x.target == null ? e.reach : undefined;
  const away = reach && ("pct" in reach ? (ref * reach.pct) / 100 : stop != null ? Math.abs(ref - stop) * reach.r : null);
  if (away != null && e.side === "short" && away >= ref) throw new InputError("That target is below zero.");
  const targets = x.target != null ? [x.target] : away != null ? [roundPx(e.side === "long" ? ref + away : ref - away, m.dec)] : (e.targets ?? []);
  if (away != null) notes.push(`${"pct" in reach! ? `${reach!.pct}%` : `${reach!.r} times the way to the stop, before fees,`} ${e.side === "long" ? "above" : "below"} ${price(ref)}: the target is ${price(targets[0]!)}.`);
  const wrong = targets.find((t) => (e.side === "long" ? t <= ref : t >= ref));
  if (wrong != null) throw new InputError(`The target ${price(wrong)} is on the wrong side of the entry ${price(ref)} for a ${e.side}.`);
  const coins = e.coins ?? (e.usd != null ? e.usd / ref : undefined);
  const said = x.risk_pct != null ? { pct: x.risk_pct } : x.risk_usd != null ? { usd: x.risk_usd } : e.risk;
  const sizeWords = coins == null ? e.side.replace(/^./, (c) => c.toUpperCase()) : `${e.side === "long" ? "Long" : "Short"} ${amount(floorQty(coins, m.dec) || coins)}`;
  const words = [`${sizeWords} ${m.coin}, ${howWords(e.how)}`, stop != null ? `stop ${price(stop)}` : "", targets.length ? `target${targets.length > 1 ? "s" : ""} ${targets.map(price).join(", ")}` : reach ? `target ${"r" in reach ? `${reach.r}R` : `${reach.pct}%`}` : "", said ? `risk ${"pct" in said ? `${said.pct}%` : `$${amount(said.usd)}`}` : ""].filter(Boolean).join(", ");
  const needs: Need[] = [...(stop == null ? ["stop" as const] : []), ...(!targets.length && !reach && e.exit !== "owner" ? ["target" as const] : []), ...(coins == null && !said ? ["size" as const] : [])];
  if (stop == null || needs.length) {
    const ask: Record<Need, string> = { stop: 'a stop ("stop 2%", or a price)', target: 'a target ("target 2R", or a price)', size: 'a size, or a risk ("risk 1%")' };
    return { ok: false, needs, words, notes, problem: `It still needs ${needs.map((n) => ask[n]).join(" and ")}.` };
  }
  // What a size loses at its stop, as the engine counts it: the way there and both fees.
  const fee = PLATFORM_FEE[/^hl-/i.test(account) ? "hyperliquid" : "propr"] / 100;
  const per = Math.abs(ref - stop) + fee * (ref + stop);
  // The size is held by max_quantity. The risk that goes with it has a little room, so a small move meanwhile doesn't cut it.
  const risk = said ?? { usd: Math.ceil(coins! * per * 1.05 * 100) / 100 };
  if (!said) notes.push(`${amount(coins!)} ${m.coin} loses about $${amount(Math.round(coins! * per * 100) / 100)} at that stop, with fees.`);
  let leverage = e.leverage;
  if (leverage == null) {
    const equity = Number(((await proprAccount(ctx, account)) as { equity?: number }).equity);
    if (!(equity > 0)) throw new Refused("The account's equity could not be read, so the leverage isn't known. Say it, like \"2x\".");
    const byRisk = ("pct" in risk ? (risk.pct / 100) * equity : risk.usd) / per;
    leverage = Math.max(1, Math.ceil((Math.min(coins ?? Infinity, byRisk) * ref) / equity));
    notes.push(`Up to ${leverage}x leverage, which is what that size takes. The account's own limits still hold.`);
  }
  const plain = !e.how.trigger && (e.how.work === "market" || e.how.work === "limit");
  const { type, limit, ...how } = howArgs(e.how);
  return {
    ok: true,
    plan: {
      words, notes, tool: plain ? "propr_place_order" : "propr_place_algo", ...(coins != null ? { asked: coins } : {}),
      args: {
        symbol: m.coin, side: e.side, type, ...(limit != null ? { [plain ? "price" : "limit"]: limit } : {}), ...how, ...("pct" in risk ? { risk_pct: risk.pct } : { total_risk_usd: risk.usd }), ...(coins != null ? { max_quantity: Number(coins.toPrecision(12)) } : {}),
        stop, targets, ...(e.exit ? { exit: e.exit } : {}), ...(e.timeframe ? { timeframe: e.timeframe } : {}), leverage, accounts: [account], reason: x.reason?.trim() || `Asked in words: "${text}"`,
      },
    },
  };
}

function close(c: Close, p: Position, account: string, m: Market): Plan {
  const notes: string[] = [];
  checkTrigger(c.how.trigger, m);
  const long = p.side === "long";
  if (c.how.work === "limit" && !c.how.trigger && (long ? c.how.limit! <= m.mark : c.how.limit! >= m.mark)) throw new InputError(`${p.symbol} is at ${price(m.mark)}: a limit at ${price(c.how.limit!)} would close the ${p.side} right away. Say "at market" for that, or "if it ${long ? "drops below" : "rises above"}" the price.`);
  let part: Args = {};
  let share = "all";
  if (c.coins != null) {
    if (c.coins > p.qty * 1.000001) throw new InputError(`The position is ${amount(p.qty)} ${p.symbol}, less than ${amount(c.coins)}.`);
    if (c.coins < p.qty * 0.999999) [part, share] = [{ quantity: c.coins }, amount(c.coins)];
  } else if (c.percent !== 100) {
    // A share is a whole number on the desk's own screen, so it is one here.
    const pct = Math.round(c.percent!);
    if (!(pct >= 1 && pct <= 100)) throw new InputError("The share to close is from 1% to 100%.");
    if (pct !== c.percent) notes.push(`${pct}%, in whole percents.`);
    if (pct < 100) [part, share] = [{ percent: pct }, `${pct}%`];
  }
  const whole = !Object.keys(part).length;
  const on = { symbol: p.symbol, account, side: p.side };
  const plain = whole && c.how.work === "market" && !c.how.trigger;
  return { words: `Close ${share} of the ${nameOf(p)}, ${howWords(c.how)}`, notes, position: p, ...(plain ? { tool: "propr_close", args: on } : { tool: "propr_place_algo", args: { ...on, reduce_only: true, ...(whole ? { percent: 100 } : part), ...howArgs(c.how) } }) };
}

async function exits(ctx: TradeCtx, x: Exits, p: Position, account: string, m: Market): Promise<Plan> {
  const s = x.stop ? await stopAt(ctx, x.stop, m, p.side, m.mark, p.entry) : null;
  const stop = s ? roundPx(s.px, m.dec) : null;
  const words = [stop != null ? `stop to ${price(stop)}` : "", x.target != null ? `target to ${price(x.target)}` : ""].filter(Boolean).join(" and ");
  return {
    words: `Set the ${nameOf(p)}'s ${words}`, position: p, notes: [...(s?.note ? [s.note] : []), ...(stop != null ? [p.stop != null ? `Its stop is at ${price(p.stop)} now.` : "It has no stop now."] : [])],
    tool: "propr_set_exits", args: { symbol: p.symbol, account, side: p.side, ...(stop != null ? { stop } : {}), ...(x.target != null ? { take_profit: x.target } : {}) },
  };
}
const trail = (x: Trail, p: Position, account: string): Plan => ({
  words: `Trail the ${nameOf(p)} by ${x.percent != null ? `${x.percent}%` : `$${price(x.usd!)}`} and close all of it when the price turns back that far`, notes: [], position: p,
  tool: "propr_trailing_stop", args: { symbol: p.symbol, account, side: p.side, ...(x.percent != null ? { trail_percent: x.percent } : { trail_usd: x.usd }) },
});

/** `list`: the markets as read a moment ago for the names in the sentence. */
export async function resolve(ctx: TradeCtx, action: Action, o: { account?: string; text: string; list?: Market[]; extra?: Extra }): Promise<Resolved & { account: string }> {
  const a = await accountFor(ctx, o.account);
  const list = o.list ?? (await markets(ctx));
  const at = (coin: string) => {
    const m = list.find((x) => x.coin === coin.toUpperCase());
    if (!m) throw new Refused(`${coin} has no price on Hyperliquid now.`);
    return m;
  };
  if (action.do === "enter") return { ...(await enter(ctx, action, a.id, at(action.coin), o.text, o.extra ?? {})), account: a.id };
  const p = positionFor(a, action);
  const m = at(p.symbol);
  const plan = action.do === "close" ? close(action, p, a.id, m) : action.do === "exits" ? await exits(ctx, action, p, a.id, m) : trail(action, p, a.id);
  return { ok: true, plan, account: a.id };
}
