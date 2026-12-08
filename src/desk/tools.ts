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
export interface Radar { at: number; universe: string[]; ideas: Idea[]; features: Record<string, Features>; signals: RadarSignal[] }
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

export interface OpenIn { coin: string; side: Side; orderType: "limit" | "market"; entry?: number; stop: number; targets: number[]; reason: string; setup?: string; expiryMin?: number; accounts?: string[]; trigger?: string; invalidation?: string; ladder?: { price: number; qtyFrac: number }[]; riskScale?: number; level?: number }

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
  let entry = x.orderType === "market" ? mid : x.entry;
  if (!(entry && entry > 0)) return refuse("a limit needs an entry price", 0);
  const bars = await ctx.market.candles(coin, "1h", 48).catch(() => [] as Bar[]);
  const radar = await ctx.market.radar().catch(() => null);
  const atr1h = atr(bars) ?? radar?.features[coin]?.atr1h ?? null;
  const states = ctx.book.states();
  const q = ctx.quality
    ? await assessEntry({
        cfg: ctx.quality, source: sourceOf(x.setup, x.reason), coin, side: x.side, orderType: x.orderType, entry, stop: x.stop, target: x.targets[0] ?? entry, level: x.level,
        mid, mids, now, maxAwayPct: ctx.guards.maxEntryAwayPct, candles: (iv, n) => ctx.market.candles(coin, iv, n),
        docs: ctx.thesisDocs?.() ?? [], journal: ctx.journalTail?.() ?? "",
        events: ctx.events ? await ctx.events().catch(() => []) : [], narratives: ctx.narratives ? await ctx.narratives().catch(() => []) : [],
      })
    : null;
  if (q && !q.ok) return refuse(q.why, entry);
  if (q?.ok) entry = q.entry;
  const notes = q?.ok ? q.notes : [];
  const why = entryReasons({ side: x.side, orderType: x.orderType, entry, stop: x.stop, mid, atr1h, lastLossAt: lastLossAt(states, coin), entriesToday: ctx.entries.today(), now }, ctx.guards);
  if (why.length) return refuse(why.join("; "), entry);
  const gate = await gateFor(ctx, coin, radar);
  const intent: Extract<Intent, { kind: "open" }> = { kind: "open", coin, side: x.side, orderType: x.orderType, entry, stop: x.stop, targets: x.targets, reason: x.reason, ...(x.setup ? { setup: x.setup } : {}), ...(x.ladder?.length ? { ladder: x.ladder } : {}), ...(x.riskScale != null && x.riskScale < 1 ? { riskScale: x.riskScale } : {}) };
  const ttl = x.expiryMin ?? (x.orderType === "market" ? ctx.guards.marketTtlMin : ctx.guards.limitTtlMin);
  const targets = ctx.accounts.filter((a) => a.enabled && (!x.accounts?.length || x.accounts.includes(a.id)));
  if (!targets.length) return refuse("no enabled account matches", entry);
  if (!ctx.entries.reserve(ctx.guards.maxEntriesPerDay)) return refuse(`${ctx.guards.maxEntriesPerDay} entries already proposed today`, entry);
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
    const z = sizeOpen(a, s, mine, mids, states, gate);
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
    if (OK.has(res.status)) sent++;
    out.push(`${line(a, res)} | qty ${t.qty} ${coin} risk $${t.riskUsd} (${t.riskPct}%) R:R ${t.rr} lev ${t.leverage}x${z.warnings.length ? ` | ${z.warnings.join("; ")}` : ""}`);
  }
  if (!sent) ctx.entries.release();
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
  const ideas = radar.ideas.slice(0, n).map((i) => `IDEA ${i.coin} ${i.side} ${i.setup} entry ${fmt(i.entry)} stop ${fmt(i.stop)} target ${fmt(i.target)} zone ${fmt(i.zone)} R:R ${i.rr.toFixed(1)} score ${i.score.toFixed(1)}${i.regime ? ` regime ${i.regime.fit} (${i.regime.note})` : ""}${i.repeat ? " repeat" : ""} | ${i.thesis.slice(0, 160)}`);
  const feats = Object.entries(radar.features).map(([c, f]) => `${c} ${fmt(f.mark)} 24h ${fmt(f.ret24hPct, 3)}% atr1h ${fmt(f.atr1h, 4)} 24h ${fmt(f.lo24h)}-${fmt(f.hi24h)} 72h ${f.range72h ? `${fmt(f.range72h.lo)}-${fmt(f.range72h.hi)}` : "-"} fund ${fmt(f.fundingApr, 3)}%apr`);
  const sigs = radar.signals.slice(0, n).map((s) => `SIGNAL ${s.ts.slice(5, 16)} ${s.severity} ${s.coin} ${s.kind}: ${s.text.slice(0, 160)}`);
  return [`radar at ${new Date(radar.at).toISOString().slice(0, 16)}Z`, ...(ideas.length ? ideas : ["no ideas"]), ...feats, ...sigs].join("\n");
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
      description: "The radar's latest scan ideas (setup, entry, stop, target, zone, R:R, score, regime fit), per-coin features (24h move, 1h ATR, 24h and 72h ranges, funding) and recent watch signals.",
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
        reason: reasonS,
      }),
      run: (x) => proposeOpen(ctx, { coin: x.coin, side: x.side, orderType: x.order_type, entry: x.entry, stop: x.stop, targets: x.targets, reason: x.reason, setup: x.setup, expiryMin: x.expiry_min, accounts: x.accounts }),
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
      description: "Withdraw an unconfirmed entry ticket (the owner deletes the resting order if placed).",
      schema: z.object({ ticket_id: z.string(), reason: reasonS }),
      run: (x) => manage(ctx, { kind: "cancel", ticketId: x.ticket_id.toUpperCase(), reason: x.reason }),
    }),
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
