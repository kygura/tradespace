// The decider's tools (zod schemas, sent as JSON Schema) and the one code path every entry takes, LLM or rules-only.
// The desk's own judgement stays here as steps that decide whether to act and shape the Intent: price and chase gating,
// the entry quality read (level anchoring, anti-chase, confidence rung), breakeven sanity, the event blackout, the
// duplicate-ticket skip, margin reclaim. The sizing, the checks and the sending are the engine's (src/engine/run.ts, via
// ctx.engine): one Intent, every account it names (default every active one), each sized on its own figures.
import { chartOf } from "../charts/settings.ts";
import type { StopAtCluster } from "../gates.ts";
import { clearOf, edgeOf, marketLine, zoneAt, type MarketRead } from "../market-read.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { atr } from "../stats.ts";
import type { Bar, Features, Idea } from "../types.ts";
import type { Broker, BrokerResult, TicketBook } from "./broker.ts";
import type { LedgerState } from "./ledger.ts";
import { pathStatus, pathText, type PathOpts } from "./path.ts";
import { roomText } from "./prompt.ts";
import { checkIntent, qtyDecimals, room } from "./risk.ts";
import type { AccountState, DeskAccount, Intent, Side, Ticket } from "./types.ts";
import { setupEntry, sourceOf, type SetupEntry } from "./setups.ts";
import type { CalEvent } from "../intel/events.ts";
import { deskWindowsBlock, entryGate, type EntryGate } from "./windows.ts";
import type { Narrative } from "../watch/narratives.ts";
import { pickRung, rungScale } from "./confidence.ts";
import type { DeskEngine } from "./engine.ts";
import { deskLines, setupsOf } from "../engine/outcome.ts";
import type { AccountOutcome } from "../engine/run.ts";
import type { AccountMode, Intent as EngineIntent } from "../engine/types.ts";
import { assessEntry, type QualityCfg } from "./quality.ts";
import { atR, breakevenError, planForPosition, planForTicket, type BreakevenStore } from "./breakeven.ts";
import { cancelGrounds, parseVerdict, reviewInput, verifyGrounds, type CancelGrounds } from "./cancel.ts";
import { chaseEntry, DEFAULT_CHASE, type ChaseCfg, type ChaseStore } from "./chase.ts";
import { DECLINE_CHECKS, JUDGMENT_CHECKS, type DeclineCheck, type DutyRun } from "./duties.ts";
import { parseBias } from "./levels.ts";
import { planReclaim } from "./reclaim.ts";
import { TIMEFRAMES, type Timeframe } from "../timeframe.ts";
import { dayVolLine, type DayVol } from "../volatility-day.ts";
import { planTune, regimeOf, type WakeTuning } from "./wakes.ts";

export interface GuardCfg {
  /** Stop at least this many ATR14 from the entry, on the setup's own timeframe (1h when it names none). */
  minStopAtr: number;
  /** ...and at most this far, % of the entry. */
  maxStopPct: number;
  /** Default ticket life: limit entries, market entries (manual execution: a market ticket is stale in minutes). */
  limitTtlMin: number;
  marketTtlMin: number;
  /** A limit entry more than this % from the mid is a wish, not a trade. */
  maxEntryAwayPct: number;
}
export const DEFAULT_GUARDS: GuardCfg = { minStopAtr: 1, maxStopPct: 8, limitTtlMin: 240, marketTtlMin: 15, maxEntryAwayPct: 4 };

export interface RadarSignal { id: string; ts: string; coin: string; kind: string; severity: string; text: string }
/** The radar as the desk sees it: the latest scan's ideas and features, and recent watch signals. */
export interface Radar { at: number; universe: string[]; ideas: Idea[]; features: Record<string, Features>; /** Venue quantity decimals by coin, from the scan. */ sizeDecimals?: Record<string, number>; signals: RadarSignal[]; /** The shared daily volatility read by coin (src/volatility-day.ts): context for stops and size. */ dayVol?: Record<string, DayVol>; /** The Perps Tape read (src/tape/), as text: evidence only. */ tape?: string[] }
export type Interval = Timeframe;
export interface Market {
  mids(): Promise<Record<string, number>>;
  candles(coin: string, interval: Interval, bars: number): Promise<Bar[]>;
  radar(): Promise<Radar>;
  /** The venue's quantity decimals for a coin, when known (the engine's table otherwise). */
  sizeDecimals?(coin: string): number | undefined;
}
export interface DeskBook extends TicketBook {
  states(): LedgerState[];
}
export interface DeskCtx {
  accounts: DeskAccount[];
  book: DeskBook;
  /** The account's broker, for what is not an entry: close, cancel, move stop, reduce, the balance refresh. */
  broker: (a: DeskAccount) => Broker;
  /** Every entry: one Intent through the execution engine (src/desk/engine.ts). */
  engine: DeskEngine;
  market: Market;
  guards: GuardCfg;
  journal: (line: string) => void;
  thesisFile: string;
  path?: PathOpts;
  now: () => number;
  /** The setups log (setups.ts): every entry built or refused. Absent: not logged. Never throws into a proposal. */
  setups?: (items: SetupEntry[]) => Promise<void>;
  /** The event calendar (src/intel/events.ts loadEvents), for the blackout on new manual-entry tickets. Absent: the
   * gate sees no events, so only session and outlier windows warn. Never throws into a proposal. */
  events?: () => Promise<CalEvent[]>;
  /** Entry quality (quality.ts): level anchoring, anti-chase, confidence and rungs. Absent: off. */
  quality?: QualityCfg | null;
  /** Each asset's research (research.ts researchDocs: LTF, then HTF), then the desk's THESIS.md. */
  thesisDocs?: () => string[];
  /** The desk journal's recent lines (BIAS lines). */
  journalTail?: () => string;
  /** The open narratives (src/watch/narratives.ts), for the narrative factor. */
  narratives?: () => Promise<Narrative[]>;
  /** Breakeven plans (breakeven.ts); `breakevenR`: every new entry ticket gets one at that many R (null: only on request). */
  breakevens?: BreakevenStore;
  breakevenR?: number | null;
  /** Chases in flight (chase.ts); absent: no chase mode. `dry`: tickets are not recorded, so a chase is not re-priced. */
  chases?: ChaseStore;
  chaseCfg?: ChaseCfg;
  dry?: boolean;
  /** The market around a coin now: clusters, crowd, dated events (src/market-read.ts). Read before every change to a trade. */
  around?: (coin: string, mark: number | null) => Promise<MarketRead>;
  /** The wake settings the agent may tune (wakes.ts). */
  tune?: { current: () => WakeTuning; usedToday: () => number; record: (patch: Partial<WakeTuning>, line: string) => void };
  /** A reviewer model for cancel grounds code cannot verify (API mode); absent: such a cancel is refused. */
  reviewCancel?: (input: string) => Promise<string>;
  /** Funding, OI, premium and book lines for these coins (flow.ts). */
  flow?: (coins: string[]) => Promise<string | null>;
  /** This run's decline-required duties (duties.ts), set by the tick. */
  duties?: DutyRun | null;
}

/** The volatility-window gate for a new entry on `coin` now: the calendar's events and the radar's outlier signals. */
export async function gateFor(ctx: DeskCtx, coin: string, radar: Radar | null): Promise<EntryGate> {
  const events = ctx.events ? await ctx.events().catch(() => [] as CalEvent[]) : [];
  return entryGate(ctx.now(), events, { coin, signals: radar?.signals ?? [] });
}

/** The volatility-windows block for a prompt or snapshot (where we are, the blackout, what comes next). */
export async function windowsText(ctx: DeskCtx, radar: Radar | null): Promise<string> {
  return deskWindowsBlock((await gateFor(ctx, "", radar)).windows);
}

const r = (x: number, d = 6) => Number(x.toPrecision(d));
const MIN = 60_000;

// ---------- tickets ----------

const ALPHA = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
const djb2 = (s: string) => {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h;
};
/** A short, phone-typeable id ("T7K2"), unique among `taken`. */
export function ticketId(seed: string, taken: ReadonlySet<string>): string {
  for (let salt = 0; ; salt++) {
    let h = djb2(`${seed}#${salt}`);
    let id = "T";
    for (let i = 0; i < 3; i++, h = Math.floor(h / ALPHA.length)) id += ALPHA[h % ALPHA.length];
    if (!taken.has(id)) return id;
  }
}
const takenIds = (states: LedgerState[]) => new Set(states.flatMap((s) => [...s.pending, ...(s.history ?? [])].map((t) => t.id)));

function makeTicket(accountId: string, intent: Intent, now: number, ttlMin: number, taken: Set<string>, extra: Partial<Ticket> & Pick<Ticket, "checks" | "warnings">): Ticket {
  const id = ticketId(`${accountId}|${JSON.stringify({ ...intent, reason: "" })}|${now}`, taken);
  taken.add(id);
  return { id, accountId, intent, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + ttlMin * MIN).toISOString(), status: "sent", ...extra };
}

const line = (a: DeskAccount, res: BrokerResult) => `${a.id}: ${res.status} ${res.detail}`;

/** What may open a trade: one of the owner's own setups, or a conjecture code has checked (src/desk/conjecture.ts). A radar idea,
 * a take verdict on a signal and the API decider's own proposal carry no origin: they are sized and logged, never sent. */
export type OpenOrigin = "setup" | "conjecture";
const mayOpen = (x: Pick<OpenIn, "origin">) => x.origin === "setup" || x.origin === "conjecture";

export interface OpenIn { /** what the trade rests on; absent: a raw signal or the model's own idea, held to dry */ origin?: OpenOrigin; /** the agent key that armed it, when one did */ key?: string; coin: string; side: Side; orderType: "limit" | "market"; entry?: number; stop: number; targets: number[]; /** no take-profit on purpose (engine Intent.exit) */ exit?: "owner" | "trail"; /** filled with each account's outcome, for a caller that acts on it */ outcomes?: AccountOutcome[]; reason: string; /** why the stop belongs at the cluster it sits at (engine Intent.stopAtCluster) */ stopAtCluster?: StopAtCluster; setup?: string; /** the chart the setup is read and its stop drawn on: the stop is measured against its ATR; absent: the 1h ATR */ timeframe?: Timeframe; expiryMin?: number; /** when a resting entry is withdrawn, ms (engine Intent.restUntil) */ restUntil?: number; /** waits far from price (engine Intent.rest) */ rest?: boolean; accounts?: string[]; trigger?: string; invalidation?: string; /** for the setups log and its grading */ setupType?: string; horizonH?: number; ladder?: { price: number; qtyFrac: number }[]; riskScale?: number; /** the level the limit waits at, when the setup waits for one */ level?: number; /** a limit at the current price: `entry` is not used */ atPrice?: boolean; breakevenAt?: number; mode?: "level" | "chase"; /** a chase re-price: skips the level anchoring */ chaseOf?: string; /** a chase re-price: folded into its order ids so it is not mistaken for a repeat of the withdrawn order */ idSalt?: string; /** filled with the ids of the tickets sent */ sentIds?: string[]; /** filled with every own order a Propr account took, for a chase to withdraw by id */ sentOrders?: Array<{ accountId: string; orderIds: string[] }>; /** a cap on the risk per account (a setup's own maxRiskPct): the engine only ever sizes under it */ riskCap?: { pct?: number; usd?: number }; /** holds every account's stored mode to this (auto becomes approve): the inbox's "auto without a fresh read" */ maxMode?: AccountMode }

const SENT = new Set(["placed", "ticketed", "proposed"]);

/** The ledger's pending, unconfirmed entry ticket for this coin and side on an account, when there is one. */
const dupTicket = (s: LedgerState | undefined, coin: string, side: Side) => s?.pending.find((t) => t.status === "sent" && t.intent.kind === "open" && t.intent.coin === coin && t.intent.side === side);

/** What a margin-limited entry needs freed: the margin of the size the budget wanted, minus the size it got. */
function marginNeed(o: AccountOutcome): number {
  const d = o.decision;
  if (!d?.accepted || d.sizedBy !== "ceiling" || !d.warnings.some((w) => /desk free margin/.test(w)) || !(d.riskUsd > 0) || !(d.budgetUsd > d.riskUsd * 1.01)) return 0;
  const wanted = d.qty * (d.budgetUsd / d.riskUsd);
  return ((wanted - d.qty) * d.avgEntry) / Math.max(1, d.setLeverage);
}

/** One entry idea to the engine: the desk's judgement first, then one Intent per confidence rung on every eligible
 * account (or `accounts`), sized and sent by the engine as each account's stored mode says. */
export async function proposeOpen(ctx: DeskCtx, x: OpenIn): Promise<string> {
  if (!mayOpen(x)) x = { ...x, maxMode: "dry" };
  const coin = x.coin.trim().toUpperCase();
  const now = ctx.now();
  const logged: SetupEntry[] = [];
  const base = (entry: number): Parameters<typeof setupEntry>[0] => ({ at: new Date(now).toISOString(), source: sourceOf(x.setup, x.reason), coin, side: x.side, orderType: x.orderType, entry, stop: x.stop, targets: x.targets, setup: x.setup ?? null, ...(x.setupType ? { type: x.setupType } : {}), ...(x.timeframe ? { timeframe: x.timeframe } : {}), ...(x.horizonH ? { horizonH: x.horizonH } : {}), trigger: x.trigger ?? x.reason, reason: x.reason, invalidation: x.invalidation ?? `${x.side === "long" ? "a trade below" : "a trade above"} the stop ${x.stop}` });
  const flush = () => (ctx.setups && logged.length ? ctx.setups(logged).catch((e) => console.error("setups log not written:", (e as Error).message)) : undefined);
  const refuse = async (why: string, entry: number) => {
    logged.push(setupEntry(base(entry), { status: "refused", refusal: why }));
    await flush();
    return `REFUSED: ${why}`;
  };
  const mids = await ctx.market.mids();
  const mid = mids[coin];
  if (!mid) return refuse(`no price for ${coin}`, x.entry ?? 0);
  const chase = x.mode === "chase" && !x.chaseOf;
  if (chase) {
    if (!ctx.chaseCfg) return refuse("chase mode is not available here", 0);
    const bias = parseBias([ctx.journalTail?.() ?? "", ...(ctx.thesisDocs?.() ?? [])], coin);
    if (bias !== x.side) return refuse(`a chase must go with the thesis bias: the BIAS for ${coin} is ${bias ?? "missing"}, this entry is ${x.side}. Write the BIAS first, or use a level entry`, 0);
    const w = await gateFor(ctx, coin, await ctx.market.radar().catch(() => null));
    if (!w.windows.active.length) return refuse("a chase needs a catalyst: no session, event or outlier window is open now", 0);
  }
  // A chase is a limit at the touch (the mid, a little through it, as far as the engine allows), re-priced every poll.
  const orderType: "limit" | "market" = chase || x.chaseOf ? "limit" : x.orderType;
  const sz = ctx.market.sizeDecimals?.(coin) ?? qtyDecimals(coin, mid);
  const entry = chase || x.chaseOf ? chaseEntry(x.side, mid, ctx.chaseCfg?.slipPct ?? DEFAULT_CHASE.slipPct, sz) : x.orderType === "market" || x.atPrice ? mid : x.entry;
  if (!(entry && entry > 0)) return refuse("a limit needs an entry price", 0);
  const bars = await ctx.market.candles(coin, "1h", 48).catch(() => [] as Bar[]);
  const radar = await ctx.market.radar().catch(() => null);
  const atr1h = atr(bars) ?? radar?.features[coin]?.atr1h ?? null;
  // The stop is judged on the setup's own chart. Unreadable: the engine's check fails and says so, never the 1h instead.
  const atrTf = x.timeframe && x.timeframe !== "1h" ? atr(await ctx.market.candles(coin, x.timeframe, 48).catch(() => [] as Bar[])) : null;
  // A normal day's range, for the line that says what the stop is worth in days: the scan's read, else closed 1d candles.
  const atr1d = radar?.dayVol?.[coin]?.range.abs ?? atr((await ctx.market.candles(coin, "1d", 20).catch(() => [] as Bar[])).filter((b) => b.t + 86_400_000 <= now));
  const states = ctx.book.states();
  const q = ctx.quality && !x.chaseOf
    ? await assessEntry({
        cfg: ctx.quality, source: sourceOf(x.setup, x.reason), coin, side: x.side, orderType: chase ? "market" : x.orderType, entry, stop: x.stop, target: x.targets[0] ?? entry, level: x.level,
        mids, now, candles: (iv, n) => ctx.market.candles(coin, iv, n),
        docs: ctx.thesisDocs?.() ?? [], journal: ctx.journalTail?.() ?? "",
        events: ctx.events ? await ctx.events().catch(() => []) : [], narratives: ctx.narratives ? await ctx.narratives().catch(() => []) : [],
      })
    : null;
  if (q && !q.ok) return refuse(q.why, entry);
  const notes = q?.ok ? q.notes : [];
  if (x.breakevenAt != null) { const e = breakevenError(x.side, entry, x.breakevenAt, mid); if (e) return refuse(e, entry); }
  const gate = await gateFor(ctx, coin, radar);
  const ttl = x.expiryMin ?? (orderType === "market" ? ctx.guards.marketTtlMin : ctx.guards.limitTtlMin);
  const targets = ctx.accounts.filter((a) => a.enabled && (!x.accounts?.length || x.accounts.includes(a.id)));
  if (!targets.length) return refuse("no enabled account matches", entry);

  // The Intent every account shares; each rung group adds its accounts, its risk scale and the quality read.
  const intentFor = (accounts: string[], rung: { rung: number; steps: string[] } | null, scale: number | undefined): EngineIntent => ({
    coin, side: x.side, orderType,
    ...(x.ladder?.length ? { ladder: x.ladder.map((l) => ({ price: l.price, weight: l.qtyFrac })) } : orderType === "limit" ? { entry } : {}),
    stop: x.stop, targets: x.targets, ...(x.exit ? { exit: x.exit } : {}), reason: x.reason, ...(x.stopAtCluster ? { stopAtCluster: x.stopAtCluster } : {}), ...(x.setup ? { setup: x.setup } : {}), ...(x.timeframe ? { timeframe: x.timeframe } : {}), ...(x.setupType ? { setupType: x.setupType } : {}), ...(x.horizonH ? { horizonH: x.horizonH } : {}),
    accounts, expiryMin: ttl, ...(x.restUntil ? { restUntil: x.restUntil } : {}), ...(x.rest ? { rest: true } : {}),
    trigger: x.trigger ?? x.reason, invalidation: x.invalidation ?? `${x.side === "long" ? "a trade below" : "a trade above"} the stop ${x.stop}`,
    ...(scale != null && scale < 1 ? { riskScale: scale } : {}),
    ...(x.riskCap ? { riskCap: x.riskCap } : {}),
    ...(x.idSalt ? { idSalt: x.idSalt } : {}),
    quality: { ...(q?.ok && q.confidence ? { confidence: q.confidence.score } : {}), ...(rung ? { rung: rung.rung } : {}), ...(q?.ok && q.level ? { level: q.level.px } : {}) },
    market: { mid, ...(atr1h != null ? { atr1h } : {}), ...(atrTf != null ? { atrTf } : {}), ...(atr1d != null ? { atr1d } : {}), ...(ctx.market.sizeDecimals?.(coin) != null ? { szDecimals: ctx.market.sizeDecimals(coin)! } : {}), blackout: gate.blackout },
  });

  const skipped: AccountOutcome[] = [];
  const groups = new Map<string, { ids: string[]; rung: { rung: number; steps: string[] } | null; scale: number | undefined }>();
  for (const a of targets) {
    const s = states.find((y) => y.accountId === a.id);
    const dup = dupTicket(s, coin, x.side);
    if (dup) { skipped.push({ accountId: a.id, label: a.label, skipped: `ticket ${dup.id} for ${x.side} ${coin} is still unconfirmed` }); continue; }
    const rung = q?.ok && q.confidence ? pickRung(q.confidence) : null;
    const scale = rung ? Math.min(x.riskScale ?? 1, rungScale(rung.rung, a.policy.riskRungs ?? ctx.quality?.rungs)) : x.riskScale;
    const key = `${rung?.rung ?? "-"}|${scale ?? "-"}`;
    const g = groups.get(key) ?? { ids: [], rung, scale };
    g.ids.push(a.id);
    groups.set(key, g);
  }

  const out: string[] = [];
  const outcomes: AccountOutcome[] = [...skipped];
  const sentIds: string[] = x.sentIds ?? [];
  // The Propr orders this entry took (entry first): a chase withdraws exactly these by id, so they are always collected.
  const sentOrders: Array<{ accountId: string; orderIds: string[] }> = x.sentOrders ?? [];
  let sent = 0;
  let firstIntent: EngineIntent | null = null;
  for (const g of groups.values()) {
    const intent = intentFor(g.ids, g.rung, g.scale);
    firstIntent ??= intent;
    // Margin reclaim: a higher-rung entry cut by free margin first withdraws the unconfirmed tickets that rank below it.
    // Judged as sent, so nothing is withdrawn for an entry its account would refuse.
    if (g.rung && !ctx.dry) {
      const look = await ctx.engine(intent, { preview: true, asSent: true, ...(x.maxMode ? { maxMode: x.maxMode } : {}) }).catch(() => [] as AccountOutcome[]);
      for (const o of look) {
        const need = marginNeed(o);
        const s = states.find((y) => y.accountId === o.accountId);
        if (!(need > 0) || !s) continue;
        const { picks } = planReclaim({ needMargin: need, rung: g.rung.rung, pending: s.pending, mids, maxAwayPct: ctx.guards.maxEntryAwayPct, exclude: { coin, side: x.side } });
        for (const p of picks) out.push(`${o.accountId}: margin reclaim, withdrew ${p.ticket.id} (${p.why}): ${await manage(ctx, { kind: "cancel", ticketId: p.ticket.id, reason: `margin reclaim for R${g.rung.rung} ${x.side} ${coin}: ${p.why}` })}`);
      }
    }
    const res = await ctx.engine(intent, { preview: ctx.dry === true, ...(x.maxMode ? { maxMode: x.maxMode } : {}), ...(x.key ? { key: x.key } : {}) }).catch((e) => [{ accountId: "*", rejected: [`the engine failed: ${(e as Error).message}`] } as AccountOutcome]);
    outcomes.push(...res);
    x.outcomes?.push(...res);
    logged.push(...setupsOf(intent, res, { now, accounts: ctx.accounts }).map((e) => ({ ...e, ...(notes.length ? { warnings: [...notes, ...e.warnings] } : {}) })));
    for (const o of res) {
      const r = o.result;
      if (!r || !SENT.has(r.status)) continue;
      sent++;
      if (r.ticketId) {
        sentIds.push(r.ticketId);
        const beAt = x.breakevenAt ?? (ctx.breakevenR ? atR(x.side, entry, x.stop, ctx.breakevenR) : null);
        if (beAt != null && ctx.breakevens && !ctx.dry) ctx.breakevens.add(planForTicket({ id: r.ticketId }, coin, x.side, beAt));
      }
      if (r.orderIds?.length) sentOrders.push({ accountId: o.accountId, orderIds: entriesFirst(r.rows, r.orderIds) });
    }
  }
  if (skipped.length && firstIntent) logged.push(...setupsOf(firstIntent, skipped, { now, accounts: ctx.accounts }));
  if (!groups.size && !skipped.length) return refuse("no enabled account matches", entry);
  out.push(deskLines(outcomes, { coin }));
  if (sent) ctx.duties?.entered.add(coin);
  if (chase && sent) {
    const c = ctx.chaseCfg!;
    if (ctx.dry || !ctx.chases) out.push(`chase: limit at the touch ${entry}; live, it would re-price every poll until filled, ${c.maxPct}% from here or ${c.maxMin}m (dry: not re-priced)`);
    else ctx.chases.add({ id: sentIds[0] ?? `chase-${coin}-${now}`, coin, side: x.side, stop: x.stop, targets: x.targets, reason: x.reason, ...(x.stopAtCluster ? { stopAtCluster: x.stopAtCluster } : {}), ...(x.origin ? { origin: x.origin } : {}), ...(x.timeframe ? { timeframe: x.timeframe } : {}), firstPx: entry, startedAt: now, ticketIds: sentIds, px: entry, ...(sentOrders.length ? { orders: sentOrders } : {}) });
  }
  ctx.journal(`PROPOSE ${x.side} ${coin} ${orderType} ${r(entry)} stop ${x.stop} tp ${x.targets.join("/")}: ${out.join(" || ")}`);
  await flush();
  return out.join("\n");
}

/** The order ids of a result with the entry orders first: a chase withdraws the entry before anything else. */
function entriesFirst(rows: Array<{ type: string; orderId?: string }> | undefined, ids: string[]): string[] {
  if (!rows) return ids;
  const entry = rows.filter((x) => x.orderId && /^(limit|market)\b/.test(x.type)).map((x) => x.orderId!);
  return [...entry, ...ids.filter((i) => !entry.includes(i))];
}

/** A position or ticket change (move_stop, reduce, close, cancel), checked and sent to the owning account's broker. */
export async function manage(ctx: DeskCtx, intent: Exclude<Intent, { kind: "open" }>): Promise<string> {
  const states = ctx.book.states();
  const s = intent.kind === "cancel" ? states.find((y) => y.pending.some((t) => t.id === intent.ticketId)) : states.find((y) => y.positions.some((p) => p.id === intent.positionId));
  const a = s && ctx.accounts.find((y) => y.id === s.accountId);
  if (!s || !a) return `REFUSED: no ${intent.kind === "cancel" ? `pending ticket ${intent.ticketId}` : `open position ${intent.positionId}`}`;
  const mids = await ctx.market.mids();
  const c = checkIntent(a, s, intent, mids, states);
  if (!c.ok) return `REFUSED: ${c.reason}`;
  const on = intent.kind === "cancel" ? s.pending.find((t) => t.id === intent.ticketId)?.intent : s.positions.find((p) => p.id === intent.positionId);
  const at = on && "coin" in on && "side" in on ? on : null;
  const read = at && ctx.around ? await ctx.around(at.coin, mids[at.coin] ?? null).catch(() => null) : null;
  const seen = read && at ? marketLine(read, at.side, { stop: intent.kind === "move_stop" ? intent.stop : null }) : "";
  if (read && at && intent.kind === "move_stop") {
    const edge = edgeOf(intent.stop, null), z = zoneAt(read, at.side, intent.stop, edge);
    if (z) c.warnings.push(`the stop ${intent.stop} sits at ${z.name}: clear of it is ${at.side === "long" ? "under" : "over"} ${r(clearOf(read, at.side, intent.stop, edge).px)}`);
  }
  const ttl = intent.kind === "close" ? ctx.guards.marketTtlMin : ctx.guards.limitTtlMin;
  const t = makeTicket(a.id, intent, ctx.now(), ttl, takenIds(states), { checks: c.checks, warnings: c.warnings });
  const res = await ctx.broker(a).send(t, a, s, room(a, s, mids));
  ctx.journal(`${intent.kind.toUpperCase()} ${intent.kind === "cancel" ? intent.ticketId : intent.positionId}: ${line(a, res)} (${intent.reason})${seen ? ` | market: ${seen}` : ""}`);
  return `${line(a, res)}${seen ? ` | market: ${seen}` : ""}`;
}

// ---------- views ----------

const fmt = (x: number | null | undefined, d = 5) => (x == null || !Number.isFinite(x) ? "-" : String(r(x, d)));

/** The radar's ideas and recent signals, compact. */
export function radarText(radar: Radar, n = 6): string {
  const ideas = radar.ideas.slice(0, n).map((i) => `IDEA ${chartOf(i)} ${i.coin} ${i.side} ${i.setup} entry ${fmt(i.entry)} stop ${fmt(i.stop)} target ${fmt(i.target)} zone ${fmt(i.zone)} R:R ${i.rr.toFixed(1)} score ${i.score.toFixed(1)}${i.regime ? ` regime ${i.regime.note}` : ""}${i.repeat ? " repeat" : ""} | ${i.thesis.slice(0, 160)}${i.evidence ? `\n  ${i.evidence.split("; tape:")[0]}` : ""}`);
  const feats = Object.entries(radar.features).map(([c, f]) => `${c} ${fmt(f.mark)} 24h ${fmt(f.ret24hPct, 3)}% atr1h ${fmt(f.atr1h, 4)} 24h ${fmt(f.lo24h)}-${fmt(f.hi24h)} 72h ${f.range72h ? `${fmt(f.range72h.lo)}-${fmt(f.range72h.hi)}` : "-"} fund ${fmt(f.fundingApr, 3)}%apr`);
  const sigs = radar.signals.slice(0, n).map((s) => `SIGNAL ${s.ts.slice(5, 16)} ${s.severity} ${s.coin} ${s.kind}: ${s.text.slice(0, 160)}`);
  const vol = Object.values(radar.dayVol ?? {}).map((v) => `VOL ${dayVolLine(v)}`);
  const tape = (radar.tape ?? []).map((l) => `TAPE ${l}`);
  return [`radar at ${new Date(radar.at).toISOString().slice(0, 16)}Z`, ...(ideas.length ? ideas : ["no ideas"]), ...feats, ...vol, ...tape, ...sigs].join("\n");
}

export function stateText(ctx: DeskCtx, states: AccountState[], mids: Record<string, number>): string {
  const p = pathStatus(ctx.accounts, states, ctx.path);
  return `${roomText(ctx.accounts, states, mids, ctx.now())}\nFunding path:\n${pathText(p)}`;
}

// ---------- tools ----------

export interface DeskTool<S extends z.ZodType = z.ZodType> { name: string; description: string; schema: S; run: (input: z.infer<S>) => Promise<string> }
const tool = <S extends z.ZodType>(t: DeskTool<S>) => t as unknown as DeskTool;

const coinS = z.string().min(2).max(20).describe('Coin symbol, e.g. "BTC"');
const reasonS = z.string().min(3).max(400);

/** A ticket withdrawn on typed grounds: verified by code, or judged valid by the reviewer, else refused and the ticket stays. */
export async function cancelWithGrounds(ctx: DeskCtx, ticketId: string, g: CancelGrounds, reason: string): Promise<string> {
  const t = ctx.book.states().flatMap((s) => s.pending).find((y) => y.id === ticketId);
  if (!t || t.intent.kind !== "open") return manage(ctx, { kind: "cancel", ticketId, reason });
  const mid = (await ctx.market.mids())[t.intent.coin];
  const c = { ticket: { coin: t.intent.coin, side: t.intent.side, entry: t.intent.entry, rung: t.rung ?? null }, mid, maxAwayPct: ctx.guards.maxEntryAwayPct, thesis: (ctx.thesisDocs?.() ?? []).join("\n\n"), narratives: ctx.narratives ? await ctx.narratives().catch(() => []) : [] };
  const v = verifyGrounds(g, c);
  const refuse = (why: string) => { ctx.journal(`CANCEL REFUSED ${ticketId}: ${why}`.slice(0, 700)); return `REFUSED: the ticket stays: ${why}`; };
  if (!v.verified) {
    if (!ctx.reviewCancel) return refuse(`the ${g.kind} grounds could not be verified (${v.detail}) and no reviewer is available`);
    const verdict = parseVerdict(await ctx.reviewCancel(reviewInput({ c, grounds: g, detail: v.detail, reason })).catch(() => ""));
    if (!verdict) return refuse(`the reviewer could not be read; the ${g.kind} grounds were not verified (${v.detail})`);
    if (verdict.verdict !== "valid") return refuse(`${verdict.objection || "the reviewer found the grounds too vague"} (${v.detail})`);
    ctx.journal(`CANCEL GROUNDS reviewed valid: ${g.kind} ${v.detail}`);
  } else ctx.journal(`CANCEL GROUNDS verified: ${g.kind} ${v.detail}`);
  return manage(ctx, { kind: "cancel", ticketId, reason: `${reason} [${g.kind}: ${v.detail}]` });
}

/** decline_required: the factual checks are verified now; a false one is refused so the decider acts or names the real one. */
export async function declineDuty(ctx: DeskCtx, coin: string, check: DeclineCheck, detail: string): Promise<string> {
  const run = ctx.duties;
  if (!run?.duties.some((d) => d.coin === coin)) return `REFUSED: no big-move duty for ${coin} in this run (${run?.duties.map((d) => d.coin).join(", ") || "none"})`;
  const states = ctx.book.states(), mids = await ctx.market.mids();
  const radar = await ctx.market.radar().catch(() => null), gate = await gateFor(ctx, coin, radar);
  let bad: string | null = null;
  if (check === "blackout") bad = gate.blackout ? null : "no event blackout is active now";
  else if (check === "already_positioned") bad = states.some((s) => s.positions.some((p) => p.coin === coin) || s.pending.some((t) => t.intent.kind === "open" && t.intent.coin === coin)) ? null : `no position or ticket on ${coin}`;
  else if (check === "quiet_regime") bad = regimeOf(coin, gate.windows, new Set()) === "quiet" ? null : `${coin} is in an active window`;
  else if (check === "no_room") bad = ctx.accounts.filter((a) => a.enabled).every((a) => { const s = states.find((y) => y.accountId === a.id); if (!s) return true; const rm = room(a, s, mids); return Math.min(rm.dailyUsd, rm.floorUsd) <= (a.size * a.policy.bufferPct) / 100; }) ? null : "an enabled account still has room above its buffer";
  if (bad) return `REFUSED: ${check} is not true: ${bad}. Decline with the check that is really missing (no_edge when nothing argues for a trade), or propose an entry that argues its way in`;
  const verified = !JUDGMENT_CHECKS.includes(check);
  run.declined.set(coin, { check, detail, verified });
  ctx.journal(`DECLINED ${coin} ${check} (${verified ? "verified" : "unverified"}): ${detail}`);
  return `ok: declined ${coin} on ${check} (${verified ? "verified" : "unverified: a reviewer reads it"})`;
}

export function makeTools(ctx: DeskCtx): DeskTool[] {
  return [
    tool({
      name: "get_accounts_state",
      description: "Every account: balance, equity, room under the daily limit and the drawdown floor (after all open stops and unconfirmed tickets), positions with ids, unconfirmed tickets, entries used today, and the funding path. Read it before acting.",
      schema: z.object({}),
      run: async () => stateText(ctx, ctx.book.states(), await ctx.market.mids()),
    }),
    tool({
      name: "get_candles",
      description: "OHLC candles from Hyperliquid for one coin, oldest first, with the ATR14 of the interval.",
      schema: z.object({ coin: coinS, interval: z.enum(["15m", "1h", "4h", "1d"]), bars: z.number().int().min(10).max(200).default(48) }),
      run: async ({ coin, interval, bars }) => {
        const b = await ctx.market.candles(coin.toUpperCase(), interval, bars);
        return [`${coin.toUpperCase()} ${interval} ATR14 ${fmt(atr(b))}`, ...b.map((x) => `${new Date(x.t).toISOString().slice(5, 16)} o${fmt(x.o)} h${fmt(x.h)} l${fmt(x.l)} c${fmt(x.c)}`)].join("\n");
      },
    }),
    tool({
      name: "get_radar",
      description: "The radar's latest scan ideas (setup, entry, stop, target, zone, R:R, score, regime fit), per-coin features (24h move, 1h ATR, 24h and 72h ranges, funding), the BTC/ETH evidence line (squeeze, OI, funding, spot vs perp), the Perps Tape read (TAPE lines: price vs OI in coins by 4h/1D/1W, 30-day OI percentile (how much leverage is open, no side), OI-weighted funding and combined OI, estimated liquidation levels with the taker split, options levels and DVOL, Coinbase premium, movers) and recent watch signals. The tape is evidence to weigh, never a rule.",
      schema: z.object({}),
      run: async () => radarText(await ctx.market.radar(), 10),
    }),
    tool({
      name: "propose_order",
      description: "Propose an entry. Code checks the stop (>= the ATR floor on `timeframe`, <= the max %) and limit placement, then the execution engine sizes it on every enabled account (or only `accounts`) against that account's own figures and sends it as the account's mode says: Propr per its stored mode (dry, approval queue or live orders), Breakout as a phone ticket. Prefer limit entries with an expiry; market only for a setup valid right now.",
      schema: z.object({
        coin: coinS,
        side: z.enum(["long", "short"]),
        order_type: z.enum(["limit", "market"]),
        entry: z.number().positive().optional().describe("Limit price (ignored for market: the mid is used)"),
        stop: z.number().positive(),
        targets: z.array(z.number().positive()).min(1).max(3).describe("Take-profit prices, nearest first; R:R is checked on the first"),
        expiry_min: z.number().int().min(10).max(720).optional().describe("Ticket life in minutes (default 240 limit, 15 market)"),
        setup: z.string().max(60).optional(),
        timeframe: z.enum(TIMEFRAMES).optional().describe("The chart the setup is read and its stop drawn on; the stop must clear that chart's ATR. Left out: the 1h ATR"),
        accounts: z.array(z.string()).optional().describe("Only these account ids (default: every enabled one)"),
        level: z.number().positive().optional().describe("Only when the setup waits for a level: the thesis or 4h/1d level the limit sits at; code checks it is real and within tolerance of the entry"),
        breakeven_at: z.number().positive().optional().describe("Once price crosses this (above the entry for a long, below for a short) code moves the stop to the entry"),
        mode: z.enum(["level", "chase"]).optional().describe('"level" (default): a limit at `entry`. "chase": get filled WITH the thesis now: only with the BIAS for this coin on this side and a volatility window open; the limit goes at the touch and code re-prices it each poll until filled or abandoned'),
        reason: reasonS,
      }),
      run: (x) => proposeOpen(ctx, { coin: x.coin, side: x.side, orderType: x.mode === "chase" ? "limit" : x.order_type, entry: x.entry, stop: x.stop, targets: x.targets, reason: x.reason, setup: x.setup, timeframe: x.timeframe, expiryMin: x.expiry_min, accounts: x.accounts, level: x.level, breakevenAt: x.breakeven_at, mode: x.mode }),
    }),
    tool({
      name: "set_breakeven",
      description: "Arm a breakeven on an OPEN position: once price crosses `price` (above the entry for a long, below for a short) code moves the stop to the entry, without waking you.",
      schema: z.object({ position_id: z.string(), price: z.number().positive(), reason: reasonS }),
      run: async (x) => {
        if (!ctx.breakevens) return "REFUSED: breakeven plans are not available here";
        const p = ctx.book.states().flatMap((s) => s.positions).find((y) => y.id === x.position_id);
        if (!p) return `REFUSED: no open position ${x.position_id}: use breakeven_at on propose_order`;
        const e = breakevenError(p.side, p.entry, x.price, (await ctx.market.mids())[p.coin]);
        if (e) return `REFUSED: ${e}`;
        ctx.breakevens.add(planForPosition(p, x.price));
        ctx.journal(`BREAKEVEN armed ${p.coin} ${p.side} ${p.id} at ${x.price} (${x.reason})`);
        return `ok: the stop moves to ${p.entry} once price crosses ${x.price}`;
      },
    }),
    tool({
      name: "move_stop",
      description: "Tighten a position's stop (never loosen). Becomes a ticket for the owner on manual accounts.",
      schema: z.object({ position_id: z.string(), stop: z.number().positive(), reason: reasonS }),
      run: (x) => manage(ctx, { kind: "move_stop", positionId: x.position_id, stop: x.stop, reason: x.reason }),
    }),
    tool({
      name: "reduce",
      description: "Take part of a position off (fraction of its quantity).",
      schema: z.object({ position_id: z.string(), fraction: z.number().gt(0).lt(1), reason: reasonS }),
      run: (x) => manage(ctx, { kind: "reduce", positionId: x.position_id, qtyFrac: x.fraction, reason: x.reason }),
    }),
    tool({
      name: "close",
      description: "Close a position at market.",
      schema: z.object({ position_id: z.string(), reason: reasonS }),
      run: (x) => manage(ctx, { kind: "close", positionId: x.position_id, reason: x.reason }),
    }),
    tool({
      name: "cancel_ticket",
      description: "Withdraw an unconfirmed entry ticket (the owner deletes the resting order if placed). Grounds are required: invalidation_hit (the level price traded through), stale_distance, higher_rung_setup, narrative_flip (a narrative slug) or other. Code verifies what it can; unverified grounds go to a reviewer, and without one the ticket stays.",
      schema: z.object({ ticket_id: z.string(), grounds: cancelGrounds, reason: reasonS }),
      run: (x) => cancelWithGrounds(ctx, x.ticket_id.toUpperCase(), x.grounds, x.reason),
    }),
    ...(ctx.tune ? [tool({
      name: "tune_wakes",
      description: "Change what wakes you, within bounds, at most twice a UTC day, only while a coin is active (a window open or a position), with a reason: moveAtr (0.5-3), approachAtr (0.2-1.5), nearAtr (0.05-1), softPersist (1-6), softCooldownMin, maxIdleMin and sessionPostMin as timeframes like \"45m\" or \"2h\". Risk, entries, budget and models are never tunable.",
      schema: z.object({ moveAtr: z.number().optional(), approachAtr: z.number().optional(), nearAtr: z.number().optional(), softPersist: z.number().optional(), softCooldownMin: z.string().optional(), maxIdleMin: z.string().optional(), sessionPostMin: z.string().optional(), reason: reasonS }),
      run: async (x) => {
        const t = ctx.tune!;
        const windows = (await gateFor(ctx, "", await ctx.market.radar().catch(() => null))).windows;
        const held = new Set(ctx.book.states().flatMap((s) => s.positions.map((p) => p.coin)));
        const anyActive = held.size > 0 || Object.keys(await ctx.market.mids()).some((c) => regimeOf(c, windows, held) === "active");
        try {
          const p = planTune(Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined)), t.current(), { usedToday: t.usedToday(), anyActive });
          t.record(p.patch, p.line);
          ctx.journal(`TUNE ${p.line}`);
          return `ok: ${p.line}`;
        } catch (e) {
          return `REFUSED: ${(e as Error).message}`;
        }
      },
    })] : []),
    ...(ctx.duties?.duties.length ? [tool({
      name: "decline_required",
      description: `Answer a BIG MOVE duty without an entry: name the ONE check that is missing (no_edge: nothing makes a trade here likelier than chance). ${DECLINE_CHECKS.filter((c) => !JUDGMENT_CHECKS.includes(c)).join(", ")} are verified by code now and a false claim is rejected; ${JUDGMENT_CHECKS.join(", ")} are your judgment, accepted as unverified and read by a reviewer.`,
      schema: z.object({ coin: coinS, check: z.enum(DECLINE_CHECKS), detail: z.string().min(3).max(400).describe("the concrete blocker: the level, the number or the position") }),
      run: (x) => declineDuty(ctx, x.coin.toUpperCase(), x.check, x.detail),
    })] : []),
    tool({
      name: "update_thesis",
      description: "Rewrite THESIS.md in full: market bias, per-coin levels and plans, what would change your mind. Keep it under 6000 characters.",
      schema: z.object({ text: z.string().min(20).max(6000) }),
      run: async ({ text }) => {
        mkdirSync(dirname(ctx.thesisFile), { recursive: true });
        writeFileSync(ctx.thesisFile, text.trim() + "\n");
        ctx.journal(`THESIS updated (${text.length} chars)`);
        return "thesis saved";
      },
    }),
    tool({
      name: "write_journal",
      description: "One journal line: what you did this run, or why nothing.",
      schema: z.object({ text: z.string().min(3).max(1000) }),
      run: async ({ text }) => (ctx.journal(text.replace(/\s+/g, " ").trim()), "journaled"),
    }),
  ];
}

/** The tools as the Messages API takes them. */
export const apiTools = (tools: DeskTool[]) => tools.map((t) => ({ name: t.name, description: t.description, input_schema: z.toJSONSchema(t.schema) as { type: "object"; [k: string]: unknown } }));

/** Run one tool call; bad input and thrown errors come back as an error result the model can read. */
export async function runTool(tools: DeskTool[], name: string, input: unknown): Promise<{ content: string; isError: boolean }> {
  const t = tools.find((x) => x.name === name);
  if (!t) return { content: `unknown tool ${name}`, isError: true };
  const p = t.schema.safeParse(input ?? {});
  if (!p.success) return { content: `bad input: ${p.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`, isError: true };
  try {
    const out = await t.run(p.data);
    return { content: out, isError: out.startsWith("REFUSED") };
  } catch (e) {
    return { content: `error: ${e instanceof Error ? e.message : String(e)}`, isError: true };
  }
}
