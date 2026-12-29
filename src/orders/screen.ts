// Orders and positions from the desk's own screen, for the signed-in owner (src/journal/app.ts mounts it).
//
// No press here sends an order. Every route runs the function the agent API runs for the same thing (src/core/ladder.ts,
// src/core/propr.ts, src/algo/api.ts), with that function's checks:
//   dry        it is worked out and recorded, nothing else.
//   approve    an entry or a cancel becomes a proposal. A close or a move of the exits is only recorded: those functions
//   auto       refuse a live call on an account that isn't on auto, and that check stays as it is. On auto each becomes a
//              proposal too; the account's mode never sends anything from here.
// A proposal goes out through the existing Approve press alone: an entry through src/engine/approve.ts, a change through
// approveChange below, which runs the live call then, under the account's lock and its mode at that moment.
import { inWords, listAlgos, placeAlgo, setExits, steerAlgo, trailingStop } from "../algo/api.ts";
import { activeAlgos, runnerAlive, wish } from "../algo/store.ts";
import { once, overRate } from "../agent/limits.ts";
import type { Tool } from "../agent/tools.ts";
import { audit } from "../core/auth.ts";
import { proprLadder, proprOrder } from "../core/ladder.ts";
import { Refused, proprCancel, proprClose, proprOrders, proprPositions, type TradeCtx } from "../core/propr.ts";
import { InputError } from "../core/risk.ts";
import { modeOf, proprDeskId, readModes, type AccountMode } from "../engine/modes.ts";
import { ProposalStore, addChange, type Change, type ChangeProposal, type Proposal } from "../exec/approvals.ts";
import { scrub } from "../exec/propr.ts";
import { PLATFORM_FEE } from "../journal/firms.ts";
import { isPaperName } from "../paper/index.ts";
import { MARKET_SLIP_PCT } from "./sizing.ts";
import { understand } from "../say/index.ts";
import type { Plan } from "../say/resolve.ts";
import { addStanding, listStanding, removeStanding } from "../say/standing.ts";
import { hlMids } from "../sources/hyperliquid.ts";

type Raw = Record<string, unknown>;
type Answer = { status: number; out: unknown };
const none = (v: unknown) => v == null || v === "";
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

const OFF = "Not switched on yet";
/** What the ticket can ask for. The ones the server works over time need its algo loop. */
const TYPES = [
  { id: "limit", label: "Limit", postOnly: true }, { id: "ladder", label: "Ladder", postOnly: true }, { id: "market", label: "Market" },
  { id: "stop", label: "Stop entry", algo: true }, { id: "twap", label: "TWAP", algo: true }, { id: "vwap", label: "VWAP", algo: true }, { id: "pov", label: "POV", algo: true },
  { id: "chase_twap", label: "Chase TWAP", algo: true, hidden: true }, { id: "chase", label: "Chase", algo: true }, { id: "iceberg", label: "Iceberg", algo: true }, { id: "swarm", label: "Swarm", algo: true },
] as const;
/** Listed with them, but it follows a position that is open: POST /api/positions/<id>/trail. */
const TRAIL = { id: "trail", label: "Trailing stop", algo: true } as const;

export async function orderTypes(ctx: TradeCtx) {
  const on = await runnerAlive(ctx);
  return { types: [...TYPES, TRAIL].filter((t) => !("hidden" in t)).map((t) => ({ id: t.id, label: t.label, available: !("algo" in t) || on, ...("postOnly" in t ? { post_only: true } : {}), ...("algo" in t && !on ? { why: OFF } : {}) })) };
}

/** The one desk account a press is for: its desk id, or its full Propr id. */
function accountOf(raw: Raw): string {
  const a = text(raw.account);
  if (!a) throw new InputError("account: which account this is for");
  if (isPaperName(a)) throw new InputError("The practice account is worked by agents, not from here.");
  return a.startsWith("urn:prp-account:") ? proprDeskId(a) : a;
}
const modeNow = async (ctx: TradeCtx, account: string): Promise<AccountMode> => modeOf(await readModes(ctx.kv), account);

// ---------- entries ----------

/** The targets as the exchange order takes them: prices, split evenly. Other shares are refused, never evened out quietly. */
function targetsOf(raw: Raw): number[] {
  const list = (Array.isArray(raw.targets) ? raw.targets : []).map((t) => (typeof t === "object" && t ? { price: Number((t as Raw).price), share: Number((t as Raw).share) } : { price: Number(t), share: NaN }));
  const shares = list.map((t) => t.share).filter(Number.isFinite);
  if (raw.rest_by_hand === true || shares.some((s) => Math.abs(s - 100 / list.length) > 1)) throw new Refused("An order at the exchange closes the same share at each target. Give every target the same share, adding to 100, or keep this as a plan.");
  return list.map((t) => t.price);
}

/** A ladder's orders as sent. One order alone is never taken for a ladder: that is a ladder missing a price, and it would
 * put the whole size on the price that is there. `orders` is how many the page showed. */
function rungsOf(raw: Raw): unknown[] {
  const list = Array.isArray(raw.rungs) ? raw.rungs : [];
  if (list.length < 2) throw new InputError("A ladder needs its start and its end price: at least two orders. Nothing was sent.");
  if (new Set(list.map((r) => Number((r as Raw | null)?.price))).size < 2) throw new InputError("Every order of this ladder is at the same price. Use a limit order for one price. Nothing was sent.");
  if (!none(raw.orders) && Number(raw.orders) !== list.length) throw new InputError(`This ladder says ${text(raw.orders) || String(raw.orders)} orders and has ${list.length}. Nothing was sent.`);
  return list;
}

const ALGO_FIELDS = ["minutes", "limit", "randomize", "rate", "clips", "aggression", "trigger_price", "trigger_when"] as const;
const given = (raw: Raw, keys: readonly string[]): Raw => Object.fromEntries(keys.flatMap((k) => (none(raw[k]) ? [] : [[k, raw[k]]])));

export async function placeFromScreen(ctx0: TradeCtx, raw: Raw, preview: boolean) {
  const account = accountOf(raw);
  const type = text(raw.type) || "limit";
  const kind = TYPES.find((t) => t.id === type);
  if (!kind) throw new InputError(`type: one of ${TYPES.map((t) => t.id).join(", ")}`);
  // A plain order that waits for a price is the server's to start too.
  const waits = !none(raw.trigger_price);
  if (("algo" in kind || waits) && !(await runnerAlive(ctx0))) throw new Refused(`${kind.label}: ${OFF.toLowerCase()}.`);
  const post = !none(raw.post_only) && raw.post_only !== false;
  if (post && !("postOnly" in kind)) throw new InputError("post_only: only for a limit or a ladder");
  const slip = Number(raw.max_slippage_pct);
  if (type === "market" && !(slip > 0 && slip <= 5)) throw new InputError("max_slippage_pct: above 0, up to 5");
  const ctx: TradeCtx = { ...ctx0, screen: type === "market" ? { maxSlipPct: slip } : {} };
  const args: Raw = {
    symbol: text(raw.coin).toUpperCase(), side: raw.side, ...(none(raw.risk_pct) ? { total_risk_usd: raw.risk_usd } : { risk_pct: raw.risk_pct }), ...given(raw, ["max_quantity"]), stop: raw.stop, targets: targetsOf(raw), leverage: raw.leverage, accounts: [account],
    reason: text(raw.reason) || "From the ticket", ...(none(raw.timeframe) ? {} : { timeframe: raw.timeframe }), dry_run: preview, ...(post ? { post_only: raw.post_only } : {}),
  };
  if (waits && (type === "limit" || type === "market")) return placeAlgo(ctx, { ...args, type, ...given(raw, ALGO_FIELDS) });
  if (type === "limit" || type === "market") return proprOrder(ctx, { ...args, type, ...(type === "limit" ? { price: raw.price } : {}) });
  if (type === "ladder") return proprLadder(ctx, { ...args, rungs: rungsOf(raw) });
  if (type === "stop") return placeAlgo(ctx, { ...args, type: "market", trigger_price: raw.price });
  return placeAlgo(ctx, { ...args, type, ...given(raw, ALGO_FIELDS) });
}

// ---------- changes to what is there ----------

type Held = { position_id: string; symbol: string; side: "long" | "short"; qty: number; entry: number; mark: number | null; stop: number | null; stops: unknown[]; targets: unknown[] };
async function heldOf(ctx: TradeCtx, account: string, id: string): Promise<Held> {
  const r = (await proprPositions(ctx, account)) as { positions?: Held[] };
  const p = r.positions?.find((x) => String(x.position_id) === id);
  if (!p) throw new Gone("This position is no longer open on that account.");
  return p;
}
export class Gone extends Error {}

const r2 = (x: number) => Math.round(x * 100) / 100;
const usd = (x: number) => `${x < 0 ? "−" : "+"}$${Math.abs(r2(x))}`;
/** The part's result at a price, after the fee already paid on it and the one to get out. */
function resultAt(p: Held, qty: number, px: number, account: string) {
  const pct = PLATFORM_FEE[/^hl-/i.test(account) ? "hyperliquid" : "propr"] / 100;
  const gross = (p.side === "long" ? px - p.entry : p.entry - px) * qty;
  const fee = qty * px * pct;
  return { price: px, fee: r2(fee), result: r2(gross - fee - qty * p.entry * pct) };
}

/** What closing `share` percent would do now. Reads only. */
export async function closePreview(ctx: TradeCtx, account: string, id: string, share: number) {
  const p = await heldOf(ctx, account, id);
  const px = (await hlMids(ctx.fetch ?? fetch).catch(() => ({}) as Record<string, number>))[p.symbol] ?? p.mark;
  if (!(px != null && px > 0)) throw new Refused("There is no live price now, so the result can't be worked out.");
  const qty = (p.qty * share) / 100;
  return { p, view: { status: "preview", coin: p.symbol, side: p.side, share, size: qty, ...resultAt(p, qty, px, account), stays_open: share === 100 ? 0 : p.qty - qty, stop: p.stop, mode: await modeNow(ctx, account) } };
}

/** Whether this can be put up for approval, or only kept: see the head of this file. */
const goesToApproval = (mode: AccountMode, kind: Change["kind"]) => mode === "auto" || (mode === "approve" && (kind === "cancel" || kind === "resume"));

async function ask(ctx: TradeCtx, x: Pick<ChangeProposal, "accountId" | "coin" | "side" | "change" | "text">) {
  const mode = await modeNow(ctx, x.accountId);
  if (!goesToApproval(mode, x.change.kind))
    return {
      status: "recorded", mode, text: x.text,
      note: mode === "dry" ? "Test account: written down, nothing sent." : "Written down, nothing sent. This account asks first, and a close or a new stop can't go out through an approval there yet. Do it at the exchange.",
    };
  const now = (ctx.now ?? Date.now)();
  const r = await new ProposalStore(ctx.kv).mutate((l) => addChange(l, x, now, crypto.randomUUID()));
  if ("error" in r) throw new Refused(r.error);
  return { status: "proposed", mode, text: x.text, proposalId: r.item.id, expiresAt: r.item.expires, ...(r.existing ? { existing: true } : {}) };
}

/** How a close is worked, beside its share. */
const HOW = ["type", "quantity", ...ALGO_FIELDS];
const workedWords = (h: Raw) => [h.type && h.type !== "market" ? algoName(String(h.type)) : "", h.minutes != null ? `over ${Number(h.minutes)} min` : "", h.limit != null ? `at ${Number(h.limit)} or better` : "", h.trigger_price != null ? `once the price is ${h.trigger_when === "above" ? "over" : h.trigger_when === "below" ? "under" : "at"} ${Number(h.trigger_price)}` : ""].filter(Boolean).map((w) => `, ${w}`).join("");
const algoName = (t: string) => TYPES.find((x) => x.id === t)?.label ?? t;

export async function closeFromScreen(ctx: TradeCtx, id: string, raw: Raw, preview: boolean) {
  const accountId = accountOf(raw);
  const share = none(raw.share) ? 100 : Number(raw.share);
  if (!(Number.isInteger(share) && share >= 1 && share <= 100)) throw new InputError("share: a whole number from 1 to 100");
  const { p, view } = await closePreview(ctx, accountId, id, share);
  // Worked over time, at a price, or a number of coins: the order loop's own order, whose dry call is the whole check.
  const how = given(raw, HOW);
  const worked = Object.keys(how).length > 0;
  if (worked) await placeAlgo(ctx, { type: "market", ...how, symbol: p.symbol, account: accountId, side: p.side, reduce_only: true, ...(none(raw.quantity) ? { percent: share } : {}), dry_run: true });
  // A part is an algo's reduce-only clip on the server, so it waits for the loop as the other algos do.
  if ((share < 100 || worked) && goesToApproval(view.mode, "close") && !(await runnerAlive(ctx))) {
    if (preview) return { ...view, blocked: `Closing a part: ${OFF.toLowerCase()}. Close all of it, or do it at the exchange.` };
    throw new Refused(`Closing a part: ${OFF.toLowerCase()}. Close all of it, or do it at the exchange.`);
  }
  if (preview) return view;
  return { ...(await ask(ctx, { accountId, coin: p.symbol, side: p.side, change: { kind: "close", positionId: id, percent: share, ...(worked ? { how } : {}) }, text: `Close ${none(raw.quantity) ? (share === 100 ? "all" : `${share}%`) : String(raw.quantity)} of the ${p.symbol} ${p.side}${worked ? workedWords(how) : ""}` })), preview: view };
}

export async function exitsFromScreen(ctx: TradeCtx, id: string, raw: Raw, preview: boolean) {
  const accountId = accountOf(raw);
  const p = await heldOf(ctx, accountId, id);
  const [stop, takeProfit] = [raw.stop, raw.take_profit].map((v) => (none(v) ? undefined : Number(v)));
  if (stop != null && p.stop != null && (p.side === "long" ? stop < p.stop : stop > p.stop)) throw new Refused(`A stop only gets tighter: it is at ${p.stop} now.`);
  // The dry call is the whole check: the wrong side of the price, and a stop that would lose more than the ones there.
  await setExits(ctx, { symbol: p.symbol, side: p.side, account: accountId, stop, take_profit: takeProfit, dry_run: true });
  const mode = await modeNow(ctx, accountId);
  const view = {
    status: "preview", coin: p.symbol, side: p.side, size: p.qty, mode,
    ...(stop != null ? { stop: { was: p.stop, ...resultAt(p, p.qty, stop, accountId) } } : {}),
    ...(takeProfit != null ? { take_profit: { was: (p.targets as Array<{ trigger: number }>)[0]?.trigger ?? null, ...resultAt(p, p.qty, takeProfit, accountId) } } : {}),
  };
  if (preview) return view;
  const words = [stop != null ? `stop to ${stop} (${usd(view.stop!.result)})` : "", takeProfit != null ? `target to ${takeProfit}` : ""].filter(Boolean).join(" and ");
  return { ...(await ask(ctx, { accountId, coin: p.symbol, side: p.side, change: { kind: "exits", positionId: id, ...(stop != null ? { stop } : {}), ...(takeProfit != null ? { takeProfit } : {}) }, text: `Move the ${p.symbol} ${p.side}'s ${words}` })), preview: view };
}

/** A stop that follows the best price from now on. The server watches it, so without its loop there is none to set, on any
 * account. The stops at the exchange stay where they are. */
export async function trailFromScreen(ctx: TradeCtx, id: string, raw: Raw, preview: boolean) {
  const accountId = accountOf(raw);
  const p = await heldOf(ctx, accountId, id);
  const [percent, away] = [raw.percent, raw.usd].map((v) => (none(v) ? undefined : Number(v)));
  // The dry call is the whole check: one distance, within its bounds.
  const r = (await trailingStop(ctx, { symbol: p.symbol, side: p.side, account: accountId, trail_percent: percent, trail_usd: away, dry_run: true })) as { algo: { triggers_at: number; best_price: number } };
  const at = r.algo.triggers_at;
  if (!(at > 0)) throw new InputError("That is further away than the price itself.");
  const mode = await modeNow(ctx, accountId);
  const [on, there] = [await runnerAlive(ctx), (await activeAlgos(ctx.kv)).some((a) => a.accountId === accountId && a.coin === p.symbol && a.spec.trail && a.want !== "cancel")];
  const blocked = !on ? "A trailing stop can't be used yet: the server's order loop, which would watch the price, is off." : there ? `A trailing stop already follows ${p.symbol} on this account. Stop it under Running first.` : null;
  const view = { status: "preview", coin: p.symbol, side: p.side, size: p.qty, mode, price: r.algo.best_price, stop: p.stop, trail: resultAt(p, p.qty, at, accountId), ...(blocked ? { blocked } : {}) };
  if (preview) return view;
  if (blocked) throw new Refused(blocked);
  const text = `Trail the ${p.symbol} ${p.side} by ${percent != null ? `${percent}%` : `$${away}`} and close all of it at market when the price turns back that far`;
  return { ...(await ask(ctx, { accountId, coin: p.symbol, side: p.side, change: { kind: "trail", positionId: id, ...(percent != null ? { percent } : { usd: away }) }, text })), preview: view };
}

export async function cancelFromScreen(ctx: TradeCtx, id: string, raw: Raw, preview: boolean) {
  const accountId = accountOf(raw);
  const r = (await proprOrders(ctx, null, accountId)) as { orders?: Array<{ order_id: string; symbol: string; position_side?: string; price: number | null; trigger: number | null }> };
  const o = r.orders?.find((x) => String(x.order_id) === id);
  if (!o) throw new Gone("This order is no longer resting on that account.");
  // The dry call refuses what a cancel must never do, such as taking a position's only stop.
  await proprCancel(ctx, { symbol: o.symbol, account: accountId, order_id: id, dry_run: true });
  const side = o.position_side === "short" ? "short" : "long";
  const words = `Cancel the ${o.symbol} ${side} order at ${o.price ?? o.trigger ?? "market"}`;
  if (preview) return { status: "preview", text: words, mode: await modeNow(ctx, accountId) };
  return ask(ctx, { accountId, coin: o.symbol, side, change: { kind: "cancel", orderId: id }, text: words });
}

/** Pause and stop only ever take orders off, so they act at once. Going on would send again: that is a proposal. */
export async function steerFromScreen(ctx: TradeCtx, id: string, act: string) {
  if (act !== "pause" && act !== "stop" && act !== "resume") throw new InputError("pause, resume or stop");
  const a = (await activeAlgos(ctx.kv)).find((x) => x.id === id);
  if (!a) throw new Gone("This order isn't running any more.");
  if (act !== "resume") return steerAlgo(ctx, { id, action: act === "stop" ? "cancel" : "pause" });
  return ask(ctx, { accountId: a.accountId, coin: a.coin, side: a.side, change: { kind: "resume", algoId: id }, text: `Go on with the ${a.coin} ${a.side} ${a.spec.type}` });
}

/** What is working now: the algos, the orders resting and the positions with their exits, per account. */
export async function running(ctx: TradeCtx) {
  type Per<K extends string> = { [k in K]?: unknown[] } & { desk_account?: string; error?: string; accounts?: Array<{ desk_account: string; error?: string } & { [k in K]?: unknown[] }> };
  const flat = <K extends string>(r: Per<K>, k: K) => (r.accounts ?? []).flatMap((a) => (a[k] ?? []).map((x) => ({ account: a.desk_account, ...(x as object) })));
  const [algos, list, orders, positions, on] = await Promise.all([
    listAlgos(ctx, {}), activeAlgos(ctx.kv), proprOrders(ctx).catch((e: unknown) => ({ failed: e })), proprPositions(ctx).catch((e: unknown) => ({ failed: e })), runnerAlive(ctx),
  ]);
  const by = new Map(list.map((a) => [a.id, a]));
  const failed = "failed" in orders || "failed" in positions;
  const unread = failed ? [] : [...(orders.accounts ?? []), ...(positions.accounts ?? [])].flatMap((a) => ((a as { error?: string }).error ? [(a as { desk_account: string }).desk_account] : []));
  return {
    on,
    algos: algos.active.map((v) => {
      const a = by.get(String(v.id));
      const ends = a?.spec.minutes != null ? a.startedAt + a.spec.minutes * 60_000 : null;
      return { ...v, words: a ? inWords(a.spec).replace(/^Algo: /, "") : null, next_at: a && a.nextAt > 0 ? new Date(a.nextAt).toISOString() : null, ends_at: ends ? new Date(ends).toISOString() : null };
    }),
    ended: algos.ended.slice(0, 5),
    orders: "failed" in orders ? null : flat(orders as Per<"orders">, "orders"),
    positions: "failed" in positions ? null : flat(positions as Per<"positions">, "positions"),
    unread: [...new Set(unread)],
  };
}

// ---------- an order in words ----------

type Ready = { path: string; body: Raw };
/** A read sentence as the request this screen would send for it by hand. */
export function requestOf(p: Plan, account: string): Ready {
  const a = p.args;
  if (p.tool === "propr_place_order" || (p.tool === "propr_place_algo" && a.reduce_only !== true)) {
    return {
      path: "/api/orders",
      body: { account, coin: a.symbol, ...given(a, ["side", "type", "price", "stop", "targets", "risk_pct", "max_quantity", "leverage", "reason", ...ALGO_FIELDS]), ...(a.total_risk_usd != null ? { risk_usd: a.total_risk_usd } : {}), ...(a.type === "market" ? { max_slippage_pct: MARKET_SLIP_PCT } : {}) },
    };
  }
  const on = (what: string, body: Raw): Ready => ({ path: `/api/positions/${encodeURIComponent(p.position!.position_id)}/${what}`, body: { account, ...body } });
  if (p.tool === "propr_set_exits") return on("exits", given(a, ["stop", "take_profit"]));
  if (p.tool === "propr_trailing_stop") return on("trail", { ...(a.trail_percent != null ? { percent: a.trail_percent } : { usd: a.trail_usd }) });
  if (p.tool === "propr_close") return on("close", { share: 100 });
  // A plain market part is the close there always was; anything else says how.
  const plain = a.type === "market" && a.quantity == null && a.trigger_price == null;
  const share = a.quantity != null ? Math.max(1, Math.min(100, Math.round((Number(a.quantity) / p.position!.qty) * 100))) : (a.percent as number);
  return on("close", { share, ...(plain ? {} : given(a, HOW)) });
}

/** Reads the owner's words and says what they come to. Nothing is asked for yet: the page sends `request` when they press. */
export async function sayFromScreen(ctx: TradeCtx, raw: Raw) {
  const account = accountOf(raw);
  const u = await understand({ ...ctx, screen: {} }, { ...raw, account });
  const { plan, action: _a, check: _c, preview: _p, call, ...out } = u;
  if (!plan) return out;
  const mode = await modeNow(ctx, account);
  const request: Ready = u.when ? { path: "/api/orders/standing", body: { ...call!.args } } : requestOf(plan, account);
  const kind = plan.tool === "propr_set_exits" ? "exits" : plan.tool === "propr_trailing_stop" ? "trail" : plan.tool === "propr_close" || plan.args.reduce_only === true ? "close" : null;
  // Whether the press leads to something they can approve, or is only written down.
  const asks = kind ? goesToApproval(mode, kind) : mode !== "dry";
  const slip = request.body.max_slippage_pct;
  return { ...out, ...(slip != null ? { notes: [...(out.notes ?? []), `At most ${slip}% slippage, or it isn't sent. The ticket takes another limit.`] } : {}), asks, request };
}

/** What a waiting instruction does on a real account when its moment comes: the same press, so the same proposal or note. */
export async function askForPlan(ctx: TradeCtx, p: Plan): Promise<{ outcome: "asked"; why: string; proposalId?: string }> {
  const { body } = requestOf(p, String(p.args.account));
  const id = p.position!.position_id;
  const r = (await (p.tool === "propr_set_exits" ? exitsFromScreen(ctx, id, body, false) : p.tool === "propr_trailing_stop" ? trailFromScreen(ctx, id, body, false) : closeFromScreen(ctx, id, body, false))) as { status: string; note?: string; proposalId?: string };
  return { outcome: "asked", why: r.status === "proposed" ? "It waits for your approval." : (r.note ?? "Written down, nothing sent."), ...(r.proposalId ? { proposalId: r.proposalId } : {}) };
}

// ---------- approval ----------

const DONE = ["closed", "cancelled", "set", "started", "asked", "filled", "sent"];
/** The owner's go-ahead for one change: the agent API's live call for it, with its own checks, mode gate and lock. */
export async function approveChange(p: ChangeProposal, ctx: TradeCtx): Promise<Pick<Proposal, "status" | "reasons" | "result">> {
  const c = p.change;
  try {
    let r: Raw;
    if (c.kind === "resume") {
      // The account's mode is read again: one that was put back to dry since goes on with nothing.
      if ((await modeNow(ctx, p.accountId)) === "dry") return { status: "refused", reasons: ["the account is a test account now: nothing sent"] };
      if (!(await wish(ctx.kv, c.algoId, "run"))) return { status: "refused", reasons: ["it isn't running any more"] };
      r = { status: "asked" };
    } else if (c.kind === "cancel") {
      if ((await modeNow(ctx, p.accountId)) === "dry") return { status: "refused", reasons: ["the account is a test account now: nothing sent"] };
      r = (await proprCancel(ctx, { symbol: p.coin, account: p.accountId, order_id: c.orderId, dry_run: false })) as Raw;
    } else {
      // The same position still, not a later one on the coin.
      const held = await heldOf(ctx, p.accountId, c.positionId);
      const on = { symbol: held.symbol, side: held.side, account: p.accountId, dry_run: false };
      if (c.kind === "exits") r = (await setExits(ctx, { ...on, stop: c.stop, take_profit: c.takeProfit })) as Raw;
      else if (c.kind === "trail") r = (await trailingStop(ctx, { ...on, trail_percent: c.percent, trail_usd: c.usd })) as Raw;
      else r = (await (c.percent === 100 && !c.how ? proprClose(ctx, on) : placeAlgo(ctx, { ...on, type: "market", reduce_only: true, ...(c.how?.quantity == null ? { percent: c.percent } : {}), ...c.how }))) as Raw;
    }
    const st = String(r.status);
    const ids = [r.order_id, ...((r.order_ids as unknown[]) ?? [])].filter((x): x is string => typeof x === "string");
    return { status: DONE.includes(st) ? "placed" : "failed", reasons: [st === "partial" ? "only a part went through: look at the account" : `${p.text}: ${st}`], ...(ids.length ? { result: ids.map((orderId) => ({ type: c.kind, orderId })) } : {}) };
  } catch (e) {
    const why = scrub(e instanceof Error ? e.message : String(e));
    return { status: e instanceof Refused || e instanceof InputError || e instanceof Gone ? "refused" : "failed", reasons: [why] };
  }
}

// ---------- HTTP ----------

const SCREEN = { id: "screen", name: "You" };
/** The same names as the agent API's tools, so one audit log reads alike. */
const asTool = (name: string, rate: "order" | "exit" | "read"): Tool => ({ name, title: name, description: "", scope: "trade:execute", readOnly: false, inputSchema: {}, once: true, rate, run: async () => null }) as unknown as Tool;

const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** GET and POST under /api/orders and /api/positions; null for any other path. The caller has checked the origin and the
 * session. `ctx` throws a Refused when the desk's settings can't be read. */
export async function screenOrders(req: Request, path: string, makeCtx: () => Promise<TradeCtx>): Promise<Response | null> {
  if (!/^\/api\/(orders|positions)(\/|$)/.test(path)) return null;
  const m = /^\/api\/(?:orders(?:\/running\/([^/]+)\/(pause|resume|stop)|\/([^/]+)\/cancel|\/(standing)(?:\/([^/]+)\/remove)?)?|positions\/([^/]+)\/(close|exits|trail))$/.exec(path);
  const preview = new URL(req.url).searchParams.get("preview") === "1";
  const attempt = async (run: () => Promise<unknown>): Promise<Answer> => {
    try {
      const out = await run();
      const st = (out as Raw | null)?.status;
      return { status: st === "refused" ? 422 : st === "proposed" ? 202 : 200, out };
    } catch (e) {
      const error = scrub(e instanceof Error ? e.message : String(e));
      return { status: e instanceof InputError ? 400 : e instanceof Gone ? 404 : e instanceof Refused ? 409 : 502, out: { error } };
    }
  };
  const read = async (run: (c: TradeCtx) => Promise<unknown>) => {
    const a = await attempt(async () => run(await makeCtx()));
    return json(a.out, a.status);
  };
  if (req.method === "GET" && path === "/api/orders/types") return read(orderTypes);
  if (req.method === "GET" && path === "/api/orders/running") return read(running);
  if (req.method === "GET" && path === "/api/orders/standing") return read((c) => listStanding(c, {}));
  if (req.method !== "POST" || !(m || path === "/api/orders/say")) return json({ error: "Not found" }, 404);

  const body = (await req.json().catch(() => null)) as Raw | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Send a JSON object." }, 400);
  // A reading asks for nothing, so it takes no request id and isn't kept.
  if (path === "/api/orders/say") return read(async (c) => {
    const over = await overRate(c.kv, SCREEN, asTool("propr_read_order", "read"), {}, (c.now ?? Date.now)());
    if (over) throw new Refused(over.error);
    return sayFromScreen(c, body);
  });
  if (preview && path.startsWith("/api/orders/standing")) return json({ error: "POST /api/orders/say shows what a waiting instruction would do." }, 400);
  if (!preview && !text(body.request_id)) return json({ error: "request_id: one per press, so a repeat never counts twice" }, 400);
  const [, algo, act, order, waiting, waitingId, position, what] = m!;
  const id = decodeURIComponent(algo ?? order ?? waitingId ?? position ?? "");
  const [name, run]: [string, (c: TradeCtx, b: Raw) => Promise<unknown>] = algo
    ? ["propr_algo_action", (c) => steerFromScreen(c, id, act!)]
    : waiting
      ? waitingId
        ? ["propr_standing_remove", (c) => removeStanding(c, { id })]
        : ["propr_standing_add", (c, b) => addStanding(c, { ...b, account: accountOf(b) })]
    : order
      ? ["propr_cancel", (c, b) => cancelFromScreen(c, id, b, preview)]
      : what === "close"
        ? ["propr_close", (c, b) => closeFromScreen(c, id, b, preview)]
        : what === "exits"
          ? ["propr_set_exits", (c, b) => exitsFromScreen(c, id, b, preview)]
          : what === "trail"
            ? ["propr_trailing_stop", (c, b) => trailFromScreen(c, id, b, preview)]
            : ["propr_place_order", (c, b) => placeFromScreen(c, b, preview)];

  const t0 = Date.now();
  let ctx: TradeCtx;
  try {
    ctx = await makeCtx();
  } catch (e) {
    return json({ error: scrub(e instanceof Error ? e.message : String(e)) }, e instanceof Refused ? 409 : 502);
  }
  const now = (ctx.now ?? Date.now)();
  const tool = asTool(name, algo || order || waiting || position ? "exit" : "order");
  const args: Raw = { ...body, ...(id ? { id } : {}), ...(act ? { action: act } : {}), dry_run: preview };
  const over = await overRate(ctx.kv, SCREEN, tool, args, now);
  const a: Answer = over ? { status: 429, out: over } : await once(ctx.kv, SCREEN, tool, args, (b) => attempt(() => run(ctx, b)));
  // A look at what would happen is not an act: only the presses are kept.
  if (!preview) await audit(ctx.kv, { at: new Date(now).toISOString(), key_id: null, key_name: SCREEN.name, via: "web", tool: name, args, ok: a.status < 400, status: a.status, result: a.out, ms: Date.now() - t0 });
  return json(a.out, a.status);
}
