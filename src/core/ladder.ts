// The agent API's ladder (propr_place_ladder, REST and MCP): the caller's zone and risk become ONE intent, handed to the
// execution engine (src/engine/run.ts), which sizes and checks it per account and sends it as each account's stored mode
// says. Nothing is sized or sent here.
//
//   accounts   every active account, or the desk ids the call names (`accounts`); the answer says what each one did.
//   risk       total_risk_usd or risk_pct is a CAP PER ACCOUNT: each account is sized to at most that, and a smaller account
//              gets less (never more) by its own firm rules, equity and room.
//   dry_run    true (the default) is a preview: the exact numbers and Propr requests per account, nothing logged, queued or
//              sent. false runs each account's stored mode (dry, approve or auto).
//   journal    one trade_review draft per account that actually placed orders.
import type { AlgoSpec } from "../algo/plan.ts";
import { loadEvents } from "../intel/events.ts";
import { entryGate } from "../desk/windows.ts";
import { agentResponse, runIntent, type AgentAccount, type AgentResponse, type RunDeps } from "../engine/index.ts";
import { orderClientOf, queueManualSend } from "../engine/approve.ts";
import { liveDeps } from "../engine/readers/accounts.ts";
import type { Intent } from "../engine/types.ts";
import { AGENT_SETUP, SCREEN_SETUP } from "../exec/approvals.ts";
import { StopAtClusterSchema, type StopAtCluster } from "../gates.ts";
import { scrub } from "../exec/propr.ts";
import { settle } from "../http.ts";
import { hlCandles, hlContexts, hlMids } from "../sources/hyperliquid.ts";
import { atr } from "../stats.ts";
import { closedDays } from "../volatility-day.ts";
import { TF_HOURS } from "../timeframe.ts";
import type { TradeCtx } from "./propr.ts";
import { InputError, parseLadderInput, rungPrices, type LadderInput } from "./risk.ts";

/** Hyperliquid's view of the coin: the mark, the quantity decimals and the venue's own leverage cap. */
async function marketOf(symbol: string, f: typeof fetch): Promise<{ mid: number | null; szDecimals: number | null }> {
  const r = await settle(hlContexts(f));
  if (!r.ok) throw new Error(`Hyperliquid market data not readable (${r.error})`);
  const c = r.value.find((x) => x.coin.toUpperCase() === symbol);
  return { mid: c?.mark ?? null, szDecimals: c?.szDecimals ?? null };
}

/** `accounts` as sent: a desk id or a list of them. Absent means every active account. */
export function accountsArg(v: unknown): string[] | undefined {
  if (v == null || v === "") return undefined;
  const list = Array.isArray(v) ? v : typeof v === "string" ? [v] : null;
  if (!list || list.some((x) => typeof x !== "string" || !x.trim())) throw new InputError("accounts: a list of desk account ids such as propr-nung1btt (leave it out for every active account)");
  return list.map((x) => String(x).trim());
}

/** `stop_at_cluster` as sent: why the stop belongs at the cluster it sits at. */
export function clusterArg(v: unknown): StopAtCluster | undefined {
  if (v == null) return undefined;
  const r = StopAtClusterSchema.safeParse(v);
  if (!r.success) throw new InputError("stop_at_cluster: {at: a price inside the cluster, why: one line of 10 to 300 characters}");
  return r.data;
}

/** `post_only` as sent. */
function postOnlyArg(v: unknown): boolean {
  if (v == null || v === "" || v === false || v === "false") return false;
  if (v === true || v === "true") return true;
  throw new InputError("post_only: true or false");
}

/** `max_quantity` as sent. */
function maxQtyArg(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  if (!(n > 0) || !Number.isFinite(n)) throw new InputError("max_quantity: above 0, in coins");
  return n;
}

/** The intent a ladder input is, with the market facts the checks need (mid, ATR, venue decimals, a release blackout). */
export function ladderIntent(x: LadderInput, market: { mid: number | null; szDecimals: number; atr1h: number | null; atrTf?: number | null; atr1d?: number | null; blackout: string | null }, accounts?: string[], claim?: StopAtCluster): Intent {
  const px = x.rungs?.length ? x.rungs.map((r) => ({ price: r.price, weight: r.weight })) : rungPrices(x.range_low, x.range_high, x.orders, market.szDecimals).map((price, i, all) => ({ price, weight: all.length > 1 ? 1 + (((x.skew ?? 1) - 1) * i) / (all.length - 1) : 1 }));
  return {
    coin: x.symbol,
    side: x.side,
    orderType: "limit",
    ...(px.length > 1 ? { ladder: px } : { entry: px[0]!.price }),
    stop: x.stop,
    targets: x.targets,
    reason: x.reason,
    ...(claim ? { stopAtCluster: claim } : {}),
    setup: AGENT_SETUP,
    ...(x.timeframe ? { timeframe: x.timeframe } : {}),
    riskCap: x.total_risk_usd != null ? { usd: x.total_risk_usd } : { pct: x.risk_pct! },
    maxLeverage: x.leverage,
    ...(accounts ? { accounts } : {}),
    market: { ...(market.mid != null ? { mid: market.mid } : {}), ...(market.atr1h != null ? { atr1h: market.atr1h } : {}), ...(market.atrTf != null ? { atrTf: market.atrTf } : {}), ...(market.atr1d != null ? { atr1d: market.atr1d } : {}), szDecimals: market.szDecimals, blackout: market.blackout },
  };
}

/** The engine's dependencies for a tool call: the live reads, the order client from the server's key, and the manual
 * ticket's phone alert for a hand-listed account. `ctx.accounts` and `ctx.now` stand in for the live ones (tests). */
export function engineDeps(ctx: TradeCtx): RunDeps {
  const f = ctx.fetch ?? fetch;
  const now = ctx.now ?? Date.now;
  const state = liveDeps(ctx.env, ctx.kv, { fetch: f });
  return { state: ctx.accounts ? { ...state, accounts: ctx.accounts } : state, env: ctx.env, kv: ctx.kv, client: orderClientOf(ctx.env, f, ctx.kv), manual: queueManualSend(ctx.kv, now), mid: async (coin) => (await hlMids(f))[coin] ?? null, now };
}

export type LadderAnswer = AgentResponse & { journal_entry_id?: string; journal_error?: string };

/** The agent's ladder, through the engine. */
export const proprLadder = (ctx: TradeCtx, raw: Record<string, unknown>): Promise<LadderAnswer> => {
  const x = parseLadderInput(raw);
  const skew = raw.skew == null || raw.skew === "" ? 1 : Number(raw.skew);
  if (!(skew >= 0.1 && skew <= 10)) throw new InputError("skew: 0.1 to 10");
  return enter(ctx, raw, { ...x, skew }, false);
};

/** One entry, market or limit, through the engine: a ladder of one rung, with the same stop, caps, checks and modes. */
export async function proprOrder(ctx: TradeCtx, raw: Record<string, unknown>): Promise<LadderAnswer> {
  const type = raw.type;
  if (type !== "market" && type !== "limit") throw new InputError("type: market or limit");
  const priced = raw.price != null && raw.price !== "";
  if (type === "limit" && !priced) throw new InputError("price: a limit order needs one");
  if (type === "market" && priced) throw new InputError("price: a market order takes none (send type limit to name a price)");
  if (raw.rungs != null || raw.range_low != null || raw.range_high != null || raw.orders != null) throw new InputError("this is one order: use propr_place_ladder for a range");
  // A market order has no price of its own: it is sized at the mid, read below. The 1 only satisfies the parser.
  const at = type === "limit" ? raw.price : 1;
  return enter(ctx, raw, parseLadderInput({ ...raw, range_low: at, range_high: at, orders: 1 }), type === "market");
}

/** One entry worked as an algo: the same parser, checks, caps and modes as a market order, for the whole size at once. */
export const proprAlgoEntry = (ctx: TradeCtx, raw: Record<string, unknown>, algo: AlgoSpec): Promise<LadderAnswer> => {
  const at = algo.type === "limit" || algo.type === "iceberg" ? algo.limit! : (algo.trigger?.px ?? null);
  const px = at ?? 1;
  return enter(ctx, raw, parseLadderInput({ ...raw, range_low: px, range_high: px, orders: 1 }), algo.type !== "limit" && algo.type !== "iceberg", algo);
};

async function enter(ctx: TradeCtx, raw: Record<string, unknown>, x: LadderInput, market: boolean, algo?: AlgoSpec): Promise<LadderAnswer> {
  const accounts = accountsArg(raw.accounts);
  const claim = clusterArg(raw.stop_at_cluster);
  const postOnly = postOnlyArg(raw.post_only);
  if (postOnly && (market || algo)) throw new InputError("post_only: only for limit orders");
  const maxQty = maxQtyArg(raw.max_quantity);
  const f = ctx.fetch ?? fetch;
  const now = (ctx.now ?? Date.now)();
  const m = await marketOf(x.symbol, f);
  const refused = (why: string): LadderAnswer => ({ status: "refused", mode: x.dry_run ? "dry_run" : "live", reasons: [why], account: { source: "none", equity: null, balance: null }, market: { symbol: x.symbol, mid: m.mid, sz_decimals: m.szDecimals }, plan: null, accounts: [] });
  if (m.szDecimals == null) return refused(`${x.symbol} is not a Hyperliquid perp`);
  // The ATR for the stop-distance check, 1h and the ladder's own timeframe, best effort: the check refuses itself when
  // the one it needs is missing. The 1d one is context only (stop_vs_day_range).
  const own = x.timeframe && x.timeframe !== "1h" ? x.timeframe : null;
  const [bars, tfBars, days, { events }] = await Promise.all([hlCandles(x.symbol, "1h", 49, f, now).catch(() => []), own ? hlCandles(x.symbol, own, 49 * TF_HOURS[own], f, now).catch(() => []) : [], closedDays(x.symbol, f, now, ctx.env).catch(() => []), loadEvents(ctx.env, f)]);
  const gate = entryGate(now, events, { coin: x.symbol });
  const limit = ladderIntent(x, { mid: m.mid, szDecimals: m.szDecimals, atr1h: atr(bars) ?? null, atrTf: atr(tfBars) ?? null, atr1d: atr(days), blackout: gate.blackout }, accounts, claim);
  const { entry: _none, ...unpriced } = limit;
  const intent: Intent = { ...(market ? { ...unpriced, orderType: "market" as const } : limit), ...(algo ? { algo } : {}), ...(postOnly ? { postOnly: true as const } : {}), ...(maxQty != null ? { maxQty } : {}), ...(ctx.paper && raw.exit === "owner" && !x.targets.length ? { exit: "owner" as const } : {}), ...(ctx.screen ? { setup: SCREEN_SETUP } : {}), ...(ctx.screen?.maxSlipPct != null && market ? { maxSlipPct: ctx.screen.maxSlipPct } : {}) };

  // From the screen an account on auto is held to a proposal, as one that asks first is.
  const outcomes = await runIntent(intent, { ...engineDeps(ctx), ...(ctx.screen ? {} : { origin: { agent: ctx.caller.name, keyId: ctx.caller.keyId } }) }, { preview: x.dry_run, ...(ctx.screen ? { maxMode: "approve" as const } : {}) });
  const answer: LadderAnswer = agentResponse(intent, outcomes, { preview: x.dry_run });
  // The paper account keeps its own record (its fills): the journal is for real trades.
  if (x.dry_run || ctx.paper || algo || ctx.screen) return answer;

  // One trade_review draft for each account that actually placed orders. The orders are already at the venue: a journal
  // failure must not turn the answer into an error the caller retries (a second ladder on top of the first).
  const notes: string[] = [];
  for (const a of answer.accounts) {
    if (a.status !== "placed" || !a.plan) continue;
    const e = await settle(writeLadderDraft(ctx.journal, { symbol: x.symbol, side: x.side, reason: x.reason }, a, now, ctx.caller.name));
    if (e.ok) {
      a.journal_entry_id = e.value.id;
      answer.journal_entry_id ??= e.value.id;
    } else {
      const err = scrub(e.error);
      a.journal_error = err;
      answer.journal_error ??= err;
      notes.push(`${a.accountId}: the orders are placed but the journal draft was not written (${err}): do not send the ladder again`);
      console.error(`agent ladder placed without a journal entry (${err}): ${a.accountId} orders ${(a.order_ids ?? []).join(", ")}`);
    }
  }
  if (notes.length) answer.reasons = [...answer.reasons, ...notes];
  return answer;
}

/** What a ladder's journal draft needs of the idea: the coin, the side and the caller's thesis. */
export type LadderNote = { symbol: string; side: "long" | "short"; reason: string };

/** The trade_review draft for one account whose ladder placed orders (the live ladder, or the owner's approval of one the
 * agent API queued). Throws when the journal cannot write it; callers decide what that means. */
export function writeLadderDraft(journal: Pick<TradeCtx["journal"], "addSystemDraft">, x: LadderNote, a: AgentAccount, now: number, caller: string) {
  const entryIds = (a.result ?? []).filter((r) => r.role === "entry" && r.order_id).map((r) => r.order_id!);
  return journal.addSystemDraft({
    kind: "trade_review",
    title: `${x.symbol} ${x.side} ladder ${Math.min(...a.plan!.rungs.map((r) => r.px))} to ${Math.max(...a.plan!.rungs.map((r) => r.px))} (${a.label ?? a.accountId})`,
    body: reviewBody(x, a, now),
    raw: x.reason,
    assets: [x.symbol],
    tags: ["agent-ladder"],
    linked_trades: entryIds,
    source: `agent:${caller}`,
  });
}

function reviewBody(x: LadderNote, a: AgentAccount, now: number): string {
  const p = a.plan!;
  const rr = p.rr.length ? p.rr.map((r) => `${r.target} (${r.fromAvg}R from the average, ${r.fromWorst}R from the worst fill)`).join(", ") : "none set";
  const rows = p.rungs.map((r, i) => {
    const e = (a.result ?? []).find((y) => y.rung === i + 1 && y.role === "entry");
    return `| ${i + 1} | ${r.px} | ${r.qty} | ${e?.status ?? e?.error ?? "?"} | ${e?.order_id ?? ""} |`;
  });
  return [
    `**Thesis.** ${x.reason}`,
    "",
    `Placed ${new Date(now).toISOString().slice(0, 16).replace("T", " ")} UTC on ${a.label ?? a.accountId}: ${p.rungs.length} limit${p.rungs.length === 1 ? "" : "s"} ${x.side} ${x.symbol} from ${Math.max(...p.rungs.map((r) => r.px))} to ${Math.min(...p.rungs.map((r) => r.px))}, stop ${p.stop}, targets ${rr}.`,
    `Risk $${p.riskUsd} (${p.riskPct}% of equity) if every rung fills, $${p.worstLossUsd} with fees; ${p.qty} ${x.symbol} at an average ${p.avgEntry}, ${p.leverage}x.`,
    "",
    "| rung | price | qty | status | order |",
    "|---|---|---|---|---|",
    ...rows,
    ...(a.reasons.length ? ["", a.reasons.join(". ") + "."] : []),
    "",
    "_Review: what happened, and was the zone right?_",
  ].join("\n");
}
