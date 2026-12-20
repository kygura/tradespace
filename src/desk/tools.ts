// The decider's tools (zod schemas, sent as JSON Schema) and the one code path every order intent takes, LLM or
// rules-only: entry guards (ported from propr-desk's backend/src/guards.ts and agent tools: ATR stop floor, R:R, limit
// entries that rest, entries per day, cooldown after a loss), then risk.ts sizing per account (room, fixed leverage,
// position caps, the hedge ban), then one ticket per account to that account's broker.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { atr } from "../stats.ts";
import type { Bar, Features, Idea } from "../types.ts";
import type { Broker, BrokerResult, TicketBook } from "./broker.ts";
import type { LedgerState } from "./ledger.ts";
import { pathStatus, pathText, type PathOpts } from "./path.ts";
import { roomText } from "./prompt.ts";
import { checkIntent, room, sizeOpen } from "./risk.ts";
import type { AccountState, DeskAccount, Intent, Side, Ticket } from "./types.ts";
import { setupEntry, sourceOf, statusOf, type SetupEntry } from "./setups.ts";
import type { CalEvent } from "../intel/events.ts";
import { deskWindowsBlock, entryGate, type EntryGate } from "./windows.ts";
import type { Narrative } from "../watch/narratives.ts";
import { pickRung, rungScale } from "./confidence.ts";
import { assessEntry, type QualityCfg } from "./quality.ts";
import { atR, breakevenError, planForPosition, planForTicket, type BreakevenStore } from "./breakeven.ts";
import { cancelGrounds, parseVerdict, reviewInput, verifyGrounds, type CancelGrounds } from "./cancel.ts";
import { chasePrice, type ChaseCfg, type ChaseStore } from "./chase.ts";
import { DECLINE_CHECKS, JUDGMENT_CHECKS, type DeclineCheck, type DutyRun } from "./duties.ts";
import { parseBias } from "./levels.ts";
import { planReclaim } from "./reclaim.ts";
import { planTune, regimeOf, type WakeTuning } from "./wakes.ts";

export interface GuardCfg {
  /** Stop at least this many 1h ATR14 from the entry. */
  minStopAtr: number;
  /** ...and at most this far, % of the entry. */
  maxStopPct: number;
  /** New entry proposals per UTC day, across accounts (one proposal sent to two accounts counts once). */
  maxEntriesPerDay: number;
  /** No new entry on a coin this long after a losing close on it. */
  cooldownMin: number;
  /** Default ticket life: limit entries, market entries (manual execution: a market ticket is stale in minutes). */
  limitTtlMin: number;
  marketTtlMin: number;
  /** A limit entry more than this % from the mid is a wish, not a trade. */
  maxEntryAwayPct: number;
}
export const DEFAULT_GUARDS: GuardCfg = { minStopAtr: 1, maxStopPct: 8, maxEntriesPerDay: 3, cooldownMin: 240, limitTtlMin: 240, marketTtlMin: 15, maxEntryAwayPct: 4 };

export interface RadarSignal { id: string; ts: string; coin: string; kind: string; severity: string; text: string }
/** The radar as the desk sees it: the latest scan's ideas and features, and recent watch signals. */
export interface Radar { at: number; universe: string[]; ideas: Idea[]; features: Record<string, Features>; signals: RadarSignal[]; /** The Perps Tape read (src/tape/), as text: evidence only. */ tape?: string[] }
export type Interval = "15m" | "1h" | "4h" | "1d";
export interface Market {
  mids(): Promise<Record<string, number>>;
  candles(coin: string, interval: Interval, bars: number): Promise<Bar[]>;
  radar(): Promise<Radar>;
}
export interface DeskBook extends TicketBook {
  states(): LedgerState[];
}
/** The day's entry slots (loop.ts's spend ledger). */
export interface Entries { today(): number; reserve(max: number): boolean; release(): void }

export interface DeskCtx {
  accounts: DeskAccount[];
  book: DeskBook;
  broker: (a: DeskAccount) => Broker;
  market: Market;
  guards: GuardCfg;
  entries: Entries;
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
  /** The thesis documents, raw markdown: LTF, HTF, then the desk's THESIS.md. */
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
  /** The wake settings the agent may tune (wakes.ts). */
  tune?: { current: () => WakeTuning; usedToday: () => number; record: (patch: Partial<WakeTuning>, line: string) => void };
  /** A reviewer model for cancel grounds code cannot verify (API mode); absent: such a cancel is refused. */
  reviewCancel?: (input: string) => Promise<string>;
  /** Funding, OI, premium and book lines for these coins (flow.ts). */
  flow?: (coins: string[]) => Promise<string | null>;
  /** This run's decline-required duties (duties.ts), set by the tick. */
  duties?: DutyRun | null;
}

/** Closed trades' pnl across the desk, newest first (the rung's win streak). */
export function outcomesOf(states: LedgerState[]): number[] {
  return states.flatMap((s) => s.closed ?? []).sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt)).map((c) => c.pnl);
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

// ---------- guards ----------

/** The latest losing close on a coin across the desk's accounts (ms), for the cooldown. */
export function lastLossAt(states: LedgerState[], coin: string): number | null {
  let t: number | null = null;
  for (const s of states) for (const c of s.closed ?? []) if (c.coin === coin && c.pnl < 0) t = Math.max(t ?? 0, Date.parse(c.closedAt));
  return t;
}

export interface EntryIn { side: Side; orderType: "limit" | "market"; entry: number; stop: number; mid: number; atr1h: number | null; lastLossAt: number | null; entriesToday: number; now: number }

/** Why an entry is refused before sizing; empty = passes. */
export function entryReasons(x: EntryIn, g: GuardCfg): string[] {
  const out: string[] = [];
  const dist = Math.abs(x.entry - x.stop);
  if (x.side === "long" ? x.stop >= x.entry : x.stop <= x.entry) out.push(`stop ${x.stop} is on the wrong side of the entry ${x.entry} for a ${x.side}`);
  if (x.atr1h == null) out.push("no 1h ATR for this coin: cannot check the stop distance");
  else if (dist < g.minStopAtr * x.atr1h) out.push(`stop ${r(dist)} from the entry is under ${g.minStopAtr} x the 1h ATR ${r(x.atr1h)} = ${r(g.minStopAtr * x.atr1h)}: noise-sized, widen it to where the idea is wrong`);
  if ((dist / x.entry) * 100 > g.maxStopPct) out.push(`stop ${((dist / x.entry) * 100).toFixed(1)}% away is over ${g.maxStopPct}%`);
  if (x.orderType === "limit") {
    const away = ((x.side === "long" ? x.mid - x.entry : x.entry - x.mid) / x.mid) * 100;
    if (away < -0.05) out.push(`a ${x.side} limit at ${x.entry} is through the mid ${x.mid} (fills at once): use order_type market or a price that rests`);
    else if (away > g.maxEntryAwayPct) out.push(`limit ${away.toFixed(1)}% from the mid is over ${g.maxEntryAwayPct}%: too far to be a plan for today`);
  }
  if (x.entriesToday >= g.maxEntriesPerDay) out.push(`${x.entriesToday} entries proposed today, the limit is ${g.maxEntriesPerDay}`);
  if (x.lastLossAt != null && x.now - x.lastLossAt < g.cooldownMin * MIN) out.push(`cooldown: a loss on this coin ${Math.round((x.now - x.lastLossAt) / MIN)}m ago, no re-entry for ${g.cooldownMin}m`);
  return out;
}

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

const OK = new Set<BrokerResult["status"]>(["sent", "placed", "proposed"]);
const line = (a: DeskAccount, res: BrokerResult) => `${a.id}: ${res.status} ${res.detail}`;

export interface OpenIn { coin: string; side: Side; orderType: "limit" | "market"; entry?: number; stop: number; targets: number[]; reason: string; setup?: string; expiryMin?: number; accounts?: string[]; trigger?: string; invalidation?: string; ladder?: { price: number; qtyFrac: number }[]; riskScale?: number; level?: number; breakevenAt?: number; mode?: "level" | "chase"; /** a chase re-price: skips the daily count and the level anchoring */ chaseOf?: string; /** filled with the ids of the tickets sent */ sentIds?: string[] }

/** One entry intent to every eligible account: guards, then sizing per account, then a ticket each. */
export async function proposeOpen(ctx: DeskCtx, x: OpenIn): Promise<string> {
  const coin = x.coin.trim().toUpperCase();
  const now = ctx.now();
  const logged: SetupEntry[] = [];
  const base = (entry: number): Parameters<typeof setupEntry>[0] => ({ at: new Date(now).toISOString(), source: sourceOf(x.setup, x.reason), coin, side: x.side, orderType: x.orderType, entry, stop: x.stop, targets: x.targets, setup: x.setup ?? null, trigger: x.trigger ?? x.reason, reason: x.reason, invalidation: x.invalidation ?? `${x.side === "long" ? "a trade below" : "a trade above"} the stop ${x.stop}` });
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
  let entry = chase ? chasePrice(x.side, mid, ctx.chaseCfg!.slipPct) : x.orderType === "market" ? mid : x.entry;
  if (!(entry && entry > 0)) return refuse("a limit needs an entry price", 0);
  const bars = await ctx.market.candles(coin, "1h", 48).catch(() => [] as Bar[]);
  const radar = await ctx.market.radar().catch(() => null);
  const atr1h = atr(bars) ?? radar?.features[coin]?.atr1h ?? null;
  const states = ctx.book.states();
  const q = ctx.quality && !x.chaseOf
    ? await assessEntry({
        cfg: ctx.quality, source: sourceOf(x.setup, x.reason), coin, side: x.side, orderType: chase ? "market" : x.orderType, entry, stop: x.stop, target: x.targets[0] ?? entry, level: x.level,
        mid, mids, now, maxAwayPct: ctx.guards.maxEntryAwayPct, candles: (iv, n) => ctx.market.candles(coin, iv, n),
        docs: ctx.thesisDocs?.() ?? [], journal: ctx.journalTail?.() ?? "",
        events: ctx.events ? await ctx.events().catch(() => []) : [], narratives: ctx.narratives ? await ctx.narratives().catch(() => []) : [],
      })
    : null;
  if (q && !q.ok) return refuse(q.why, entry);
  if (q?.ok && !chase) entry = q.entry;
  const notes = q?.ok ? q.notes : [];
  if (x.breakevenAt != null) { const e = breakevenError(x.side, entry, x.breakevenAt, mid); if (e) return refuse(e, entry); }
  const why = entryReasons({ side: x.side, orderType: x.orderType, entry, stop: x.stop, mid, atr1h, lastLossAt: lastLossAt(states, coin), entriesToday: ctx.entries.today(), now }, ctx.guards);
  if (why.length) return refuse(why.join("; "), entry);
  const gate = await gateFor(ctx, coin, radar);
  const intent: Extract<Intent, { kind: "open" }> = { kind: "open", coin, side: x.side, orderType: x.orderType, entry, stop: x.stop, targets: x.targets, reason: x.reason, ...(x.setup ? { setup: x.setup } : {}), ...(x.ladder?.length ? { ladder: x.ladder } : {}), ...(x.riskScale != null && x.riskScale < 1 ? { riskScale: x.riskScale } : {}) };
  const ttl = x.expiryMin ?? (x.orderType === "market" ? ctx.guards.marketTtlMin : ctx.guards.limitTtlMin);
  const targets = ctx.accounts.filter((a) => a.enabled && (!x.accounts?.length || x.accounts.includes(a.id)));
  if (!targets.length) return refuse("no enabled account matches", entry);
  if (!x.chaseOf && !ctx.entries.reserve(ctx.guards.maxEntriesPerDay)) return refuse(`${ctx.guards.maxEntriesPerDay} entries already proposed today`, entry);
  const sentIds: string[] = x.sentIds ?? [];
  const taken = takenIds(states);
  const out: string[] = [];
  let sent = 0;
  for (const a of targets) {
    const s = states.find((y) => y.accountId === a.id);
    if (!s) { out.push(`${a.id}: no state`); continue; }
    const rm = room(a, s, mids);
    const dup = s.pending.find((t) => t.status === "sent" && t.intent.kind === "open" && t.intent.coin === coin && t.intent.side === x.side);
    if (dup) {
      out.push(`${a.id}: skipped, ticket ${dup.id} for ${x.side} ${coin} is still unconfirmed`);
      logged.push(setupEntry(base(entry), { account: a, status: "skipped", room: rm, refusal: `ticket ${dup.id} for ${x.side} ${coin} is still unconfirmed` }));
      continue;
    }
    const rung = q?.ok && q.confidence ? pickRung(q.confidence, outcomesOf(states), s.equity) : null;
    const scale = rung ? Math.min(intent.riskScale ?? 1, rungScale(rung.rung, a.policy.riskRungs ?? ctx.quality?.rungs)) : intent.riskScale;
    const mine = scale != null && scale < 1 ? { ...intent, riskScale: scale } : intent;
    let z = sizeOpen(a, s, mine, mids, states, gate);
    if (z.ok && z.sizedBy === "leverage" && rung && !ctx.dry) {
      // margin reclaim: unconfirmed tickets that rank below this entry give their margin up first
      const free = sizeOpen(a, { ...s, pending: s.pending.filter((t) => t.intent.kind !== "open") }, mine, mids, states, gate);
      const need = free.ok ? free.marginUsd - z.marginUsd : 0;
      const { picks } = planReclaim({ needMargin: need, rung: rung.rung, pending: s.pending, mids, maxAwayPct: ctx.guards.maxEntryAwayPct, exclude: { coin, side: x.side } });
      for (const p of picks) out.push(`${a.id}: margin reclaim, withdrew ${p.ticket.id} (${p.why}): ${await manage(ctx, { kind: "cancel", ticketId: p.ticket.id, reason: `margin reclaim for R${rung.rung} ${x.side} ${coin}: ${p.why}` })}`);
      if (picks.length) { const s2 = ctx.book.states().find((y) => y.accountId === a.id) ?? s; z = sizeOpen(a, s2, mine, mids, ctx.book.states(), gate); }
    }
    if (z.ok) z.warnings.unshift(...notes, ...(rung ? [`rung R${rung.rung} (${rung.steps.join(", ")}): ${Math.round((scale ?? 1) * 100)}% of the account's risk`] : []));
    if (!z.ok) {
      out.push(`${a.id}: not sent: ${z.reason}`);
      logged.push(setupEntry(base(entry), { account: a, status: "refused", room: rm, refusal: z.reason, checks: z.checks, warnings: z.warnings }));
      continue;
    }
    const t = makeTicket(a.id, mine, now, ttl, taken, { qty: z.qty, notionalUsd: z.notionalUsd, leverage: z.leverage, riskUsd: z.riskUsd, riskPct: z.riskPct, rr: z.rr ?? undefined, checks: z.checks, warnings: z.warnings, ...(q?.ok && q.confidence ? { confidence: q.confidence.score } : {}), ...(rung ? { rung: rung.rung } : {}), ...(q?.ok && q.level ? { level: q.level.px } : {}) });
    const res = await ctx.broker(a).send(t, a, s, rm);
    const st = statusOf(res.status);
    logged.push(setupEntry(base(entry), { account: a, status: st, ticket: t, room: rm, ...(st === "ready" || st === "dry" ? {} : { refusal: res.detail }) }));
    if (OK.has(res.status)) {
      sent++;
      sentIds.push(t.id);
      const beAt = x.breakevenAt ?? (ctx.breakevenR ? atR(x.side, entry, x.stop, ctx.breakevenR) : null);
      if (beAt != null && ctx.breakevens && !ctx.dry) ctx.breakevens.add(planForTicket(t, coin, x.side, beAt));
    }
    out.push(`${line(a, res)} | qty ${t.qty} ${coin} risk $${t.riskUsd} (${t.riskPct}%) R:R ${t.rr} lev ${t.leverage}x${z.warnings.length ? ` | ${z.warnings.join("; ")}` : ""}`);
  }
  if (!sent && !x.chaseOf) ctx.entries.release();
  if (sent) ctx.duties?.entered.add(coin);
  if (chase && sent) {
    const c = ctx.chaseCfg!;
    if (ctx.dry || !ctx.chases) out.push(`chase: limit at the touch ${entry}; live, it would re-price every poll until filled, ${c.maxPct}% from here or ${c.maxMin}m (dry: not re-priced)`);
    else ctx.chases.add({ id: sentIds[0]!, coin, side: x.side, stop: x.stop, targets: x.targets, reason: x.reason, firstPx: entry, startedAt: now, ticketIds: sentIds, px: entry });
  }
  ctx.journal(`PROPOSE ${x.side} ${coin} ${x.orderType} ${r(entry)} stop ${x.stop} tp ${x.targets.join("/")}: ${out.join(" || ")}`);
  await flush();
  return out.join("\n");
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
  const ttl = intent.kind === "close" ? ctx.guards.marketTtlMin : ctx.guards.limitTtlMin;
  const t = makeTicket(a.id, intent, ctx.now(), ttl, takenIds(states), { checks: c.checks, warnings: c.warnings });
  const res = await ctx.broker(a).send(t, a, s, room(a, s, mids));
  ctx.journal(`${intent.kind.toUpperCase()} ${intent.kind === "cancel" ? intent.ticketId : intent.positionId}: ${line(a, res)} (${intent.reason})`);
  return line(a, res);
}

// ---------- views ----------

const fmt = (x: number | null | undefined, d = 5) => (x == null || !Number.isFinite(x) ? "-" : String(r(x, d)));

/** The radar's ideas and recent signals, compact. */
export function radarText(radar: Radar, n = 6): string {
  const ideas = radar.ideas.slice(0, n).map((i) => `IDEA ${i.coin} ${i.side} ${i.setup} entry ${fmt(i.entry)} stop ${fmt(i.stop)} target ${fmt(i.target)} zone ${fmt(i.zone)} R:R ${i.rr.toFixed(1)} score ${i.score.toFixed(1)}${i.regime ? ` regime ${i.regime.fit} (${i.regime.note})` : ""}${i.repeat ? " repeat" : ""} | ${i.thesis.slice(0, 160)}${i.evidence ? `\n  ${i.evidence.split("; tape:")[0]}` : ""}`);
  const feats = Object.entries(radar.features).map(([c, f]) => `${c} ${fmt(f.mark)} 24h ${fmt(f.ret24hPct, 3)}% atr1h ${fmt(f.atr1h, 4)} 24h ${fmt(f.lo24h)}-${fmt(f.hi24h)} 72h ${f.range72h ? `${fmt(f.range72h.lo)}-${fmt(f.range72h.hi)}` : "-"} fund ${fmt(f.fundingApr, 3)}%apr`);
  const sigs = radar.signals.slice(0, n).map((s) => `SIGNAL ${s.ts.slice(5, 16)} ${s.severity} ${s.coin} ${s.kind}: ${s.text.slice(0, 160)}`);
  const tape = (radar.tape ?? []).map((l) => `TAPE ${l}`);
  return [`radar at ${new Date(radar.at).toISOString().slice(0, 16)}Z`, ...(ideas.length ? ideas : ["no ideas"]), ...feats, ...tape, ...sigs].join("\n");
}

export function stateText(ctx: DeskCtx, states: AccountState[], mids: Record<string, number>): string {
  const p = pathStatus(ctx.accounts, states, ctx.path);
  return `${roomText(ctx.accounts, states, mids, ctx.now())}\nentries proposed today ${ctx.entries.today()}/${ctx.guards.maxEntriesPerDay}\nFunding path:\n${pathText(p)}`;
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
  const states = ctx.book.states(), mids = await ctx.market.mids(), now = ctx.now();
  const radar = await ctx.market.radar().catch(() => null), gate = await gateFor(ctx, coin, radar);
  let bad: string | null = null;
  if (check === "blackout") bad = gate.blackout ? null : "no event blackout is active now";
  else if (check === "entry_limit_reached") bad = ctx.entries.today() >= ctx.guards.maxEntriesPerDay ? null : `${ctx.entries.today()} of ${ctx.guards.maxEntriesPerDay} entries used today`;
  else if (check === "loss_cooldown") { const l = lastLossAt(states, coin); bad = l != null && now - l < ctx.guards.cooldownMin * MIN ? null : `no losing close on ${coin} within ${ctx.guards.cooldownMin}m`; }
  else if (check === "already_positioned") bad = states.some((s) => s.positions.some((p) => p.coin === coin) || s.pending.some((t) => t.intent.kind === "open" && t.intent.coin === coin)) ? null : `no position or ticket on ${coin}`;
  else if (check === "quiet_regime") bad = regimeOf(coin, gate.windows, new Set()) === "quiet" ? null : `${coin} is in an active window`;
  else if (check === "no_room") bad = ctx.accounts.filter((a) => a.enabled).every((a) => { const s = states.find((y) => y.accountId === a.id); if (!s) return true; const rm = room(a, s, mids); return Math.min(rm.dailyUsd, rm.floorUsd) <= (a.size * a.policy.bufferPct) / 100; }) ? null : "an enabled account still has room above its buffer";
  if (bad) return `REFUSED: ${check} is not true: ${bad}. Propose an entry, or decline with the check that really blocks it`;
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
      description: "The radar's latest scan ideas (setup, entry, stop, target, zone, R:R, score, regime fit), per-coin features (24h move, 1h ATR, 24h and 72h ranges, funding), the BTC/ETH evidence line (squeeze, OI, funding, spot vs perp), the Perps Tape read (TAPE lines: price vs OI by 4h/1D/1W, 30-day OI percentile and fade context, OI-weighted funding and combined OI, estimated liquidation levels with the taker split, options levels and DVOL, Coinbase premium, movers) and recent watch signals. The tape is evidence to weigh, never a rule.",
      schema: z.object({}),
      run: async () => radarText(await ctx.market.radar(), 10),
    }),
    tool({
      name: "propose_order",
      description: "Propose an entry. Code checks the stop (>= the 1h ATR floor, <= the max %), limit placement, entries per day and the loss cooldown, then sizes a ticket for every enabled account where it fits the rules (or only `accounts`) and sends each to its broker (phone alert for Breakout). Prefer limit entries with an expiry; market only for a setup valid right now.",
      schema: z.object({
        coin: coinS,
        side: z.enum(["long", "short"]),
        order_type: z.enum(["limit", "market"]),
        entry: z.number().positive().optional().describe("Limit price (ignored for market: the mid is used)"),
        stop: z.number().positive(),
        targets: z.array(z.number().positive()).min(1).max(3).describe("Take-profit prices, nearest first; R:R is checked on the first"),
        expiry_min: z.number().int().min(10).max(720).optional().describe("Ticket life in minutes (default 240 limit, 15 market)"),
        setup: z.string().max(60).optional(),
        accounts: z.array(z.string()).optional().describe("Only these account ids (default: every enabled one)"),
        level: z.number().positive().optional().describe("The thesis or 4h/1d level the limit entry sits at; code checks it is within tolerance of the entry"),
        breakeven_at: z.number().positive().optional().describe("Once price crosses this (above the entry for a long, below for a short) code moves the stop to the entry"),
        mode: z.enum(["level", "chase"]).optional().describe('"level" (default): a limit resting at a level. "chase": get filled WITH the thesis now: only with the BIAS for this coin on this side and a volatility window open; the limit goes at the touch and code re-prices it each poll until filled or abandoned'),
        reason: reasonS,
      }),
      run: (x) => proposeOpen(ctx, { coin: x.coin, side: x.side, orderType: x.mode === "chase" ? "limit" : x.order_type, entry: x.entry, stop: x.stop, targets: x.targets, reason: x.reason, setup: x.setup, expiryMin: x.expiry_min, accounts: x.accounts, level: x.level, breakevenAt: x.breakeven_at, mode: x.mode }),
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
      description: `Answer a BIG MOVE duty without an entry: name the ONE check that blocks it. ${DECLINE_CHECKS.filter((c) => !JUDGMENT_CHECKS.includes(c)).join(", ")} are verified by code now and a false claim is rejected; ${JUDGMENT_CHECKS.join(", ")} are your judgment, accepted as unverified and read by a reviewer.`,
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
