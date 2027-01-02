// The setups inbox: setups he (or a client he connects, Claude, Claude Duet, Claude Code) submits straight to
// Tradespace over the agent API or MCP, instead of hard-coding them or merging a PR. Each setup has a lifecycle the
// desk loop on Ample drives:
//
//   logged  submitted, not watched (arm it to have the desk act on it)
//   armed   the desk watches its trigger every poll; near the trigger it wakes the routine to hydrate it; on the
//           trigger it asks the decider (decider.ts) and routes a take by each account's mode
//   held    a hold from him or the routine: watched for expiry only, no decision until released
//   fired   the decider said take and the desk routed it (dry: logged only; approve: queued; auto: sent)
//   skipped the decider or a guard said no at the trigger
//   open    he reports a fill (trade_fill), or logged a trade already taken (trade_log)
//   closed  he reports the exit (trade_close)
//   cancelled / expired
//
// Per-account modes (dry by default, approve, auto) live in the engine's store, kv desk:modes (src/engine/modes.ts).
//
// Storage (Upstash, shared by Vercel, Ample and the watch): one capped document written only by compare-and-set,
//   desk:inbox        { items: newest first, at most INBOX_MAX; updatedAt }
// and the desk's own snapshot (accounts, rooms, the last cadence wake), written by the desk loop alone:
//   desk:inbox:state  { accounts, at, lastReviewWakeAt }
// The daily private backup (src/history/docs.ts, Turso) copies both. They never go to git: the repo is public.
import type { Conjecture } from "./conjecture.ts";
import { z } from "zod";
import type { Kv } from "../journal/store.ts";
import { CHECK_KINDS, parseCheck } from "../thesis/contract.ts";
import { ConsensusSchema } from "../verdicts/record.ts";
import type { SetupTiming, TimingView } from "./timing.ts";
import type { Room, Side } from "./types.ts";
import { capInbox, changeInbox, emptyInbox, INBOX_KEY, INBOX_MAX, INBOX_STATE_KEY, LIVE_STATES, readInbox, readInboxIfMoved, SETUP_STATES, SetupError, type SetupState } from "./inbox-store.ts";
import { consensusBacked, crowdGate, CrowdClaimSchema, crowdRead, FORCED_MAX_AGE_DEFAULT_MIN, StopAtClusterSchema, type CrowdClaim, type CrowdRead, type StopAtCluster } from "../gates.ts";
import type { ForcedFlow } from "../watch/forced.ts";
import { checkLines, type Unbacked } from "../numbers-check.ts";
import { edgeOf, nearestRung } from "./edge.ts";
import { TIMEFRAMES, type Timeframe } from "../timeframe.ts";
import { planGate, samePlan, type CheckDue, type PlanCheck, type PlanInfo } from "./plan.ts";
import { ROUTINE_KEY_ID } from "../agent/env-key.ts";
import { ACCOUNT_MODES, modeOf, setMode as setStoredMode, type AccountMode } from "../engine/modes.ts";
export { capInbox, changeInbox, emptyInbox, INBOX_KEY, INBOX_MAX, INBOX_STATE_KEY, LIVE_STATES, readInbox, readInboxIfMoved, SETUP_STATES, SetupError, type SetupState };

export const ANNOTATIONS_MAX = 40;
export const EVENTS_MAX = 60;
export const TEXT_MAX = 1200;

export { ACCOUNT_MODES, modeOf, type AccountMode };
export const ANNOTATION_KINDS = ["narrative", "data", "risk", "note"] as const;
export const DECISIONS = ["take", "skip", "hold"] as const;
export type Decision = (typeof DECISIONS)[number];

export interface Annotation {
  at: string;
  by: string;
  kind: (typeof ANNOTATION_KINDS)[number];
  text: string;
  /** Does it argue for the trade, against it, or neither. */
  view: "supports" | "against" | "neutral";
  /** A veto: the rules decider skips a setup that carries one. */
  veto: boolean;
  /** https sources read for it. */
  sources: string[];
}
/** The routine's structured read on a setup: the research distilled into what the desk acts on. One per setup, the
 * newest replaces the last (the old one stays in the events). The server reads it at the trigger:
 *   verdict skip / hold, or a bias against the side: no fire;
 *   it holds no confidence, probability or size: those are the model's guesses, and code acts on data and limits;
 *   no fresh read (SETUP_READ_MAX_AGE): auto accounts fall back to SETUP_AUTO_WITHOUT_READ (approve by default). */
export interface SetupRead {
  at: string;
  by: string;
  verdict: ReadVerdict;
  bias: "long" | "short" | "neutral";
  thesis: string;
  invalidation: string | null;
  /** Positioning and flows behind it, in a line each: funding, OI, liquidation map, news. */
  evidence: string[];
  sources: string[];
  /** Version 2 of the read (docs/timing-spec.md section 3); absent on older reads. */
  consensus?: { side: "long" | "short" | "none"; evidence: string } | null;
  againstConsensus?: boolean | null;
  /** On reads from before the model's odds were dropped: kept for the calibration report, nothing else reads it. */
  pTarget?: number | null;
  /** Code's read of the crowd at write time (src/gates.ts), each reading with its source; null with no map. */
  crowd?: CrowdRead | null;
  /** The model's consensus side matches code's map: true, false, or null with no fresh map to check against. */
  consensusBacked?: boolean | null;
  /** Who decided againstConsensus: code from a fresh map, or the model's own line when there was none. */
  againstBy?: "code" | "model" | null;
  /** Lines of this read (thesis, invalidation, evidence N, consensus) that print a number nothing the server holds for
   * the setup backs (src/numbers-check.ts, readPayload below), with those numbers as printed. Kept, not dropped, so he
   * sees which claims had no source; empty when every number was backed; absent on reads from before the check. */
  unbacked?: Unbacked[];
  /** The id of the key that wrote it. */
  byKey?: string;
}
export const READ_VERDICTS = ["go", "hold", "skip"] as const;
export type ReadVerdict = (typeof READ_VERDICTS)[number];

export interface SetupEvent { at: string; by: string; what: string }
export interface Trigger { op: "above" | "below"; level: number }

export interface ManualSetup {
  id: string;
  createdAt: string;
  updatedAt: string;
  /** The key (or session) that submitted it. */
  by: string;
  /** The id of the key that submitted it, and of the one that armed it or last changed its levels ("owner" on the desk
   * page). Absent on setups from before they were kept. */
  submitKey?: string;
  armKey?: string;
  state: SetupState;
  /** Desk account ids; empty: every enabled account. */
  accounts: string[];
  coin: string;
  side: Side;
  orderType: "limit" | "market";
  /** Limit entries (a ladder when more than one); empty for a market entry. */
  entries: number[];
  stop: number;
  targets: number[];
  /** The chart it is read and its stop drawn on: the stop is measured against that chart's ATR. Null or absent: the 1h. */
  timeframe?: Timeframe | null;
  /** When the desk asks the decider. Absent: a limit fires when the price reaches its nearest entry, a market at once. */
  trigger: Trigger | null;
  expiresAt: string | null;
  /** Caps on top of each account's own policy: risk % of balance, and the R:R the rules decider wants. */
  maxRiskPct: number | null;
  minRR: number | null;
  rationale: string;
  invalidation: string | null;
  /** A price that kills the idea once it trades before entry: a long at or under it, a short at or over it. Optional;
   * the stop always counts (deadBy below). */
  invalidationLevel?: number | null;
  /** When the stop and the invalidation level were last set: price before this never retires the setup. */
  levelsAt?: string;
  /** Why the desk retired it, when price traded through its stop or invalidation level before entry. */
  retired?: { at: string; why: "stop" | "invalidation"; level: number; price: number } | null;
  tags: string[];
  annotations: Annotation[];
  /** The routine's latest structured read (setup_read); null until one is written. */
  read: SetupRead | null;
  hold: { at: string; by: string; reason: string } | null;
  /** The desk's sizing per account, refreshed after a submit or an update (nothing sent). */
  preview: { at: string; lines: string[] } | null;
  needsPreview: boolean;
  /** When the routine was woken because the price came near the trigger (once per arming). */
  nearWakeAt: string | null;
  /** The decider's latest answer. holdUntil: it is asked again after this while the trigger still holds. */
  decision: { at: string; by: string; decision: Decision; reason: string; accounts: string[] | null; holdUntil: string | null } | null;
  fired: { at: string; lines: string[] } | null;
  fill: { at: string; price: number; qty: number | null; accountId: string | null; note: string } | null;
  close: { at: string; price: number; pnlUsd: number | null; resultPct: number | null; note: string } | null;
  events: SetupEvent[];
  /** The ledger thesis it rests on (docs/THESIS.md); absent on setups from before the timing layer. */
  thesisId?: string | null;
  /** The open narratives on its coin it comes from, by slug (docs/setups.md). Never read by anything that sends an order. */
  narratives?: string[];
  /** What it waits for besides the price trigger: ledger checks and the trapped side breaking (src/desk/timing.ts). */
  timing?: SetupTiming | null;
  /** armed, triggered or stale, set by the watch each tick; null until first read. Never written by a client. */
  timingState?: TimingView | null;
  /** With the crowd, against it or no crowd, and why, as the submitter wrote it. Checked at the trigger (src/gates.ts). */
  crowdClaim?: CrowdClaim | null;
  /** Why the stop belongs at the cluster it sits at, as the submitter wrote it. It speaks for this stop only. */
  stopAtCluster?: StopAtCluster | null;
  /** Set on a trade the model started (src/desk/conjecture.ts); absent on the owner's own setups. */
  conjecture?: Conjecture | null;
  /** Its limits go out as soon as it is armed and rest at the firm until something in 'cancels' happens. */
  rest?: boolean;
  /** It armed itself inside a mandate, so the mandate is checked again when it goes out and while its entry rests. */
  mandate?: boolean;
  /** A daily or weekly mandate trade that rests no take-profit: its exits are the owner's record (src/desk/exit.ts). */
  held?: boolean;
  runner?: { since?: string; done?: string } | null;
  /** Its resting entries were asked back, when and why. */
  withdrawn?: { at: string; why: string } | null;
  /** The setups it replaced when it was submitted (supersede below). */
  replaces?: string[];
  /** The newer setup that replaced it, when one did. */
  replacedBy?: string | null;
  /** Set on a plan the model wrote (src/desk/plan.ts); absent on the owner's own setups. */
  plan?: PlanInfo | null;
  /** The checker has not answered these levels yet. */
  checkDue?: CheckDue | null;
  /** The checker's answer to these levels. */
  check?: PlanCheck | null;
}

/** The kind a setup is graded under: a model's conjecture, the owner's first tag, else the owner's own ("owner"). */
export const typeOfInbox = (s: Pick<ManualSetup, "conjecture" | "tags" | "plan">): string => (s.conjecture ? "conjecture" : s.plan?.from === "reader" ? "reader" : s.tags?.[0]?.trim().toLowerCase() || "owner");

export interface InboxDoc {
  items: ManualSetup[];
  /** Account modes live in the engine's store (src/engine/modes.ts, kv desk:modes), not here. Older docs still carry
   * the field; it is read once, for the migration, and never written. */
  updatedAt: string | null;
}

/** What the desk loop publishes for clients: its accounts, their room and mode inputs. */
export interface AccountView {
  id: string;
  label: string;
  platform: string;
  broker: string;
  enabled: boolean;
  balance: number | null;
  equity: number | null;
  room: Pick<Room, "dailyUsd" | "floorUsd" | "toTargetUsd" | "binding"> | null;
  openPositions: number;
  pendingTickets: number;
  /** Positions, unfilled tickets and coins with an entry resting. */
  openTrades?: number;
}
export interface InboxState { at: string | null; accounts: AccountView[]; lastReviewWakeAt: string | null }

// ---------- input schemas (the trust boundary: unknown fields are refused) ----------

const price = z.number().finite().positive();
const line = (max: number) => z.string().trim().min(1).max(max);
const coin = z.string().trim().min(1).max(20).transform((s) => s.toUpperCase());
const timeframe = z.enum(TIMEFRAMES).describe("The chart the setup is read and its stop drawn on: the desk measures the stop against this chart's ATR. Left out: the 1h ATR.");
const accountIds = z.array(z.string().trim().min(1).max(80)).max(10);
const slugs = z.array(z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,79}$/, "a narrative's slug"));
const thesisId = z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9_.:-]+$/, "a ledger thesis id");
/** A ledger check object (docs/THESIS.md), parsed by the ledger's own parser so the kinds and bounds stay one contract. */
const timingCheck = z
  .object({ kind: z.enum(CHECK_KINDS) })
  .loose()
  .transform((v, ctx) => {
    try {
      return parseCheck(v, "check");
    } catch (e) {
      ctx.addIssue({ code: "custom", message: (e as Error).message });
      return z.NEVER;
    }
  });
/** The timing trigger: every check must hold, and with forced the side opposite the trade must be trapped and breaking. */
const timingSchema = z
  .object({ checks: z.array(timingCheck).max(6).default([]), forced: z.boolean().default(false) })
  .strict()
  .refine((x) => x.checks.length > 0 || x.forced, { message: "a timing trigger needs at least one check or forced: true" });

export const SubmitSchema = z
  .object({
    coin,
    side: z.enum(["long", "short"]),
    order_type: z.enum(["limit", "market"]).default("limit"),
    entries: z.array(price).max(10).default([]),
    stop: price,
    targets: z.array(price).min(1).max(6),
    /** The chart the setup is read and its stop drawn on: the stop must clear that chart's ATR. Left out: the 1h ATR. */
    timeframe: timeframe.optional(),
    accounts: accountIds.default([]),
    trigger: z.object({ op: z.enum(["above", "below"]), level: price }).strict().optional(),
    thesis_id: thesisId.optional(),
    timing: timingSchema.optional(),
    /** Where the trade stands to the crowd, and why. Left out: against a crowd it waits until the crowd breaks. */
    crowd: CrowdClaimSchema.optional(),
    /** Why the stop belongs at the cluster it sits at: without it an account on auto refuses the entry. */
    stop_at_cluster: StopAtClusterSchema.optional(),
    expires_in_hours: z.number().positive().max(24 * 30).optional(),
    max_risk_pct: z.number().positive().max(10).optional(),
    min_rr: z.number().positive().max(20).optional(),
    rationale: line(TEXT_MAX),
    invalidation: line(400).optional(),
    /** A price that kills the idea once it trades before entry (long: at or under, short: at or over). */
    invalidation_level: price.optional(),
    /** Send the limits once armed and let them rest far from price. Needs invalidation_level: what cancels them. */
    rest: z.boolean().optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(12).default([]),
    /** The open narratives on this coin it comes from, by slug. They say why it exists and decide nothing. */
    narratives: slugs.optional(),
    /** Ids of live setups this one replaces, on any coin, side or chart. A live setup on the same coin, side and chart is
     * replaced whether or not it is named here. */
    replaces: z.array(z.string().trim().min(1).max(20).transform((v) => v.toUpperCase())).max(10).default([]),
    arm: z.boolean().default(true),
    hydrate: z.boolean().default(true),
  })
  .strict()
  .superRefine((x, ctx) => {
    if (x.order_type === "limit" && !x.entries.length) ctx.addIssue({ code: "custom", path: ["entries"], message: "a limit needs at least one entry price" });
    if (x.order_type === "market" && x.entries.length) ctx.addIssue({ code: "custom", path: ["entries"], message: "a market entry takes no entry prices" });
    const long = x.side === "long";
    for (const e of x.entries) if (long ? x.stop >= e : x.stop <= e) ctx.addIssue({ code: "custom", path: ["stop"], message: `the stop must sit ${long ? "below" : "above"} every entry` });
    const ref = x.entries.length ? (long ? Math.max(...x.entries) : Math.min(...x.entries)) : null;
    if (ref != null) for (const t of x.targets) if (long ? t <= ref : t >= ref) ctx.addIssue({ code: "custom", path: ["targets"], message: `targets must sit ${long ? "above" : "below"} the entries` });
    if (x.rest && (x.order_type !== "limit" || x.invalidation_level == null)) ctx.addIssue({ code: "custom", path: ["rest"], message: "a resting order is a limit with an invalidation_level, the price that cancels it" });
    if (x.rest && x.trigger) ctx.addIssue({ code: "custom", path: ["trigger"], message: "a resting order goes out at once: it takes no trigger" });
    const inv = x.invalidation_level;
    if (inv != null && ref != null && (long ? inv >= ref : inv <= ref)) ctx.addIssue({ code: "custom", path: ["invalidation_level"], message: `the invalidation level must sit ${long ? "below" : "above"} the nearest entry` });
  });
export type SubmitInput = z.input<typeof SubmitSchema>;

export const UpdateSchema = z
  .object({
    id: z.string().trim().min(1),
    entries: z.array(price).max(10).optional(),
    stop: price.optional(),
    targets: z.array(price).min(1).max(6).optional(),
    timeframe: z.union([timeframe, z.null()]).optional(),
    accounts: accountIds.optional(),
    trigger: z.union([z.object({ op: z.enum(["above", "below"]), level: price }).strict(), z.null()]).optional(),
    thesis_id: z.union([thesisId, z.null()]).optional(),
    narratives: slugs.optional(),
    timing: z.union([timingSchema, z.null()]).optional(),
    crowd: z.union([CrowdClaimSchema, z.null()]).optional(),
    stop_at_cluster: z.union([StopAtClusterSchema, z.null()]).optional(),
    expires_in_hours: z.number().positive().max(24 * 30).optional(),
    max_risk_pct: z.union([z.number().positive().max(10), z.null()]).optional(),
    min_rr: z.union([z.number().positive().max(20), z.null()]).optional(),
    rationale: line(TEXT_MAX).optional(),
    invalidation: line(400).optional(),
    invalidation_level: z.union([price, z.null()]).optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
  })
  .strict();

export const AnnotateSchema = z
  .object({
    id: z.string().trim().min(1),
    kind: z.enum(ANNOTATION_KINDS).default("note"),
    text: line(TEXT_MAX),
    view: z.enum(["supports", "against", "neutral"]).default("neutral"),
    veto: z.boolean().default(false),
    sources: z.array(z.string().trim().url().startsWith("https://")).max(8).default([]),
    hold: z.boolean().default(false),
  })
  .strict();

export const ReadSchema = z
  .object({
    id: z.string().trim().min(1),
    verdict: z.enum(READ_VERDICTS),
    bias: z.enum(["long", "short", "neutral"]),
    thesis: line(TEXT_MAX),
    invalidation: z.string().trim().max(400).optional(),
    evidence: z.array(line(300)).max(12).default([]),
    sources: z.array(z.string().trim().url().startsWith("https://")).max(12).default([]),
    consensus: ConsensusSchema.optional(),
    against_consensus: z.boolean().optional(),
  })
  .strict()
  .superRefine((x, ctx) => {
    const c = x.consensus;
    if (!c || c.side === "none" || x.against_consensus == null || x.bias === "neutral") return;
    if ((c.side !== x.bias) !== x.against_consensus) ctx.addIssue({ code: "custom", path: ["against_consensus"], message: `contradicts consensus.side ${c.side} for a ${x.bias} bias` });
  });

export const FillSchema = z
  .object({ id: z.string().trim().min(1), price, qty: z.number().positive().optional(), account: z.string().trim().min(1).max(80).optional(), note: z.string().trim().max(400).default("") })
  .strict();
export const CloseSchema = z
  .object({ id: z.string().trim().min(1), price, pnl_usd: z.number().finite().optional(), result_pct: z.number().finite().optional(), note: z.string().trim().max(400).default("") })
  .strict();
export const LogTradeSchema = z
  .object({
    coin,
    side: z.enum(["long", "short"]),
    fill_price: price,
    qty: z.number().positive().optional(),
    stop: price,
    targets: z.array(price).max(6).default([]),
    account: z.string().trim().min(1).max(80).optional(),
    rationale: line(TEXT_MAX),
    tags: z.array(z.string().trim().min(1).max(40)).max(12).default([]),
  })
  .strict();

// ---------- pure transitions ----------


const iso = (ms: number) => new Date(ms).toISOString();
const DEFAULT_TTL_H = 72;

export function setupId(now: number, taken: ReadonlySet<string>): string {
  let n = now;
  for (;;) {
    const id = `S${n.toString(36).slice(-6).toUpperCase()}`;
    if (!taken.has(id)) return id;
    n += 1;
  }
}

/** A setup with nothing in it yet, for a caller that fills in the trade (conjecture-store.ts). */
export function blankSetup(o: { now: number; by: string; taken: ReadonlySet<string> }): ManualSetup {
  const at = iso(o.now);
  return {
    id: setupId(o.now, o.taken), createdAt: at, updatedAt: at, by: o.by, state: "logged", accounts: [], coin: "", side: "long", orderType: "limit", entries: [], stop: 0, targets: [], timeframe: null,
    trigger: null, expiresAt: null, maxRiskPct: null, minRR: null, rationale: "", invalidation: null, invalidationLevel: null, levelsAt: at, retired: null, tags: [], annotations: [], read: null, hold: null,
    preview: null, needsPreview: true, nearWakeAt: null, decision: null, fired: null, fill: null, close: null, events: [], thesisId: null, timing: null, timingState: null, replaces: [], replacedBy: null,
  };
}

export const withEvent = (s: ManualSetup, at: string, by: string, what: string): ManualSetup => event(s, at, by, what);

const event = (s: ManualSetup, at: string, by: string, what: string): ManualSetup => ({ ...s, updatedAt: at, events: [...s.events, { at, by, what: what.slice(0, 300) }].slice(-EVENTS_MAX) });

export function newSetup(raw: unknown, o: { now: number; by: string; key?: string; taken: ReadonlySet<string> }): ManualSetup {
  const x = SubmitSchema.parse(raw);
  const at = iso(o.now);
  const s: ManualSetup = {
    id: setupId(o.now, o.taken),
    createdAt: at,
    updatedAt: at,
    by: o.by,
    ...(o.key ? { submitKey: o.key, ...(x.arm ? { armKey: o.key } : {}) } : {}),
    state: x.arm ? "armed" : "logged",
    accounts: x.accounts,
    coin: x.coin,
    side: x.side,
    orderType: x.order_type,
    entries: x.entries,
    stop: x.stop,
    targets: x.targets,
    timeframe: x.timeframe ?? null,
    trigger: x.trigger ?? null,
    expiresAt: iso(o.now + (x.expires_in_hours ?? DEFAULT_TTL_H) * 3_600_000),
    maxRiskPct: x.max_risk_pct ?? null,
    minRR: x.min_rr ?? null,
    rationale: x.rationale,
    invalidation: x.invalidation ?? null,
    invalidationLevel: x.invalidation_level ?? null,
    ...(x.rest ? { rest: true } : {}),
    levelsAt: at,
    retired: null,
    tags: x.tags,
    annotations: [],
    read: null,
    hold: null,
    preview: null,
    needsPreview: true,
    nearWakeAt: null,
    decision: null,
    fired: null,
    fill: null,
    close: null,
    events: [],
    thesisId: x.thesis_id ?? null,
    ...(x.narratives?.length ? { narratives: x.narratives } : {}),
    timing: x.timing ? { checks: x.timing.checks, forced: x.timing.forced } : null,
    timingState: null,
    crowdClaim: x.crowd ?? null,
    ...(x.stop_at_cluster ? { stopAtCluster: x.stop_at_cluster } : {}),
    replaces: x.replaces,
    replacedBy: null,
    // The routine's own plan: on the board, and checked before it can go on.
    ...(o.key === ROUTINE_KEY_ID ? { plan: { from: "run" as const, exit: "target" as const, condition: null, waits: null }, checkDue: { at, why: "new" as const } } : {}),
  };
  const s2 = event(s, at, o.by, `submitted ${x.arm ? "armed" : "logged"}${x.timing ? `, timing ${x.timing.checks.length} check(s)${x.timing.forced ? " + forced" : ""}` : ""}${x.thesis_id ? `, thesis ${x.thesis_id}` : ""}`);
  return x.thesis_id ? s2 : event(s2, at, "desk", "warning: no thesis_id, so no thesis gates it (name the ledger thesis it rests on)");
}

/**
 * Whether price has traded through a setup's stop or its invalidation level since its levels were set, before any
 * entry fired: a long at or under, a short at or over. `range` is the high and low traded since then (candles and the
 * live mid together). Only logged, armed or held setups: a fired or open one is a position, and its stop is the
 * broker's. A dead setup never stays live (his rule, Dec 9: a replaced or broken plan is retired, never shown).
 */
export function deadBy(s: ManualSetup, range: { hi: number; lo: number }): { why: "stop" | "invalidation"; level: number; price: number } | null {
  if (!LIVE_STATES.includes(s.state) || s.fired || s.fill) return null;
  // Until its trigger closes a plan has no entry to be stopped out of: price can sit past its stop and still come back.
  if (s.plan?.waits && !s.plan.waits.closedAt) return null;
  const long = s.side === "long";
  const touched = (level: number) => (long ? range.lo <= level : range.hi >= level);
  const extreme = long ? range.lo : range.hi;
  if (!(extreme > 0)) return null;
  if (touched(s.stop)) return { why: "stop", level: s.stop, price: extreme };
  const inv = s.invalidationLevel;
  if (inv != null && touched(inv)) return { why: "invalidation", level: inv, price: extreme };
  return null;
}

/** When a setup's stop and invalidation level took effect (setups from before levelsAt: their creation). */
export const levelsSince = (s: ManualSetup) => Date.parse(s.levelsAt ?? s.createdAt);

/** A plan that stops standing before it could fill keeps when, so its result is not read past that. */
export const planOver = (s: ManualSetup, at: string, why: string): Partial<ManualSetup> => (s.plan ? { plan: { ...s.plan, over: { at, why } }, checkDue: null } : {});

/** Whether a caller id is an agent's key, not the owner's own page. */
export const isAgentKey = (k: string | undefined): boolean => k != null && k !== "owner" && k !== "session";
/** The agent key a setup would open for. None once the owner armed or released it: then it is his. */
export const agentKeyOf = (s: Pick<ManualSetup, "armKey" | "submitKey">): string | undefined => {
  const k = s.armKey ?? s.submitKey;
  return isAgentKey(k) ? k : undefined;
};

/** The owner submitted it, or armed it himself: no agent retires it by submitting another. */
const ownersOwn = (s: ManualSetup) => (s.submitKey == null ? s.by === "you" : !isAgentKey(s.submitKey)) || (s.armKey != null && !isAgentKey(s.armKey));

/** The setup after an edit, checked as a whole again (a new stop must still sit beyond every entry). Only live setups. */
export function updateSetup(s: ManualSetup, raw: unknown, o: { now: number; by: string; key?: string }): ManualSetup {
  const x = UpdateSchema.parse(raw);
  if (!LIVE_STATES.includes(s.state)) throw new SetupError(`setup ${s.id} is ${s.state}; only logged, armed or held setups can change`);
  if (s.conjecture) throw new SetupError(`${s.id} is a conjecture: its levels were checked as a whole, so submit a new one instead of editing it`);
  const merged = {
    coin: s.coin,
    side: s.side,
    order_type: s.orderType,
    entries: x.entries ?? s.entries,
    stop: x.stop ?? s.stop,
    targets: x.targets ?? s.targets,
    accounts: x.accounts ?? s.accounts,
    ...((x.trigger === undefined ? s.trigger : x.trigger) ? { trigger: x.trigger === undefined ? s.trigger! : x.trigger! } : {}),
    rationale: x.rationale ?? s.rationale,
    ...((x.invalidation ?? s.invalidation) ? { invalidation: x.invalidation ?? s.invalidation! } : {}),
    ...((x.invalidation_level === undefined ? s.invalidationLevel : x.invalidation_level) != null ? { invalidation_level: (x.invalidation_level === undefined ? s.invalidationLevel : x.invalidation_level)! } : {}),
    tags: x.tags ?? s.tags,
    ...(s.rest ? { rest: true } : {}),
  };
  const ok = SubmitSchema.parse(merged);
  const at = iso(o.now);
  const changed = Object.keys(x).filter((k) => k !== "id");
  // Another trade than the one that was read: the read no longer speaks for it.
  const trade = (y: Pick<ManualSetup, "entries" | "stop" | "targets" | "timeframe" | "trigger">) => JSON.stringify([y.entries, y.stop, y.targets, y.timeframe ?? null, y.trigger ?? null]);
  const levels = { entries: ok.entries, stop: ok.stop, targets: ok.targets, timeframe: x.timeframe !== undefined ? x.timeframe : s.timeframe, trigger: ok.trigger ?? null };
  const newTrade = trade(s) !== trade(levels);
  // Another plan than the one the checker answered, whoever changed it.
  const newTiming = x.timing !== undefined && JSON.stringify(x.timing && { checks: x.timing.checks, forced: x.timing.forced }) !== JSON.stringify(s.timing && { checks: s.timing.checks, forced: s.timing.forced });
  const recheck = !!s.plan && !s.checkDue && (newTiming || !samePlan(s.check?.on ?? s, { ...s, ...levels }));
  const next: ManualSetup = {
    ...s,
    entries: ok.entries,
    stop: ok.stop,
    targets: ok.targets,
    ...(x.timeframe !== undefined ? { timeframe: x.timeframe } : {}),
    accounts: ok.accounts,
    trigger: ok.trigger ?? null,
    rationale: ok.rationale,
    invalidation: ok.invalidation ?? null,
    invalidationLevel: ok.invalidation_level ?? null,
    // New levels are judged from now on: what price did before they were set does not count against them.
    ...(x.stop !== undefined || x.invalidation_level !== undefined || x.entries ? { levelsAt: at } : {}),
    tags: ok.tags,
    expiresAt: x.expires_in_hours != null ? iso(o.now + x.expires_in_hours * 3_600_000) : s.expiresAt,
    maxRiskPct: x.max_risk_pct === undefined ? s.maxRiskPct : x.max_risk_pct,
    minRR: x.min_rr === undefined ? s.minRR : x.min_rr,
    needsPreview: true,
    nearWakeAt: x.trigger !== undefined || x.entries ? null : s.nearWakeAt,
    decision: null,
    ...(newTrade ? { read: null, ...(o.key ? { armKey: o.key } : {}) } : {}),
    ...(x.thesis_id !== undefined ? { thesisId: x.thesis_id } : {}),
    ...(x.narratives !== undefined ? { narratives: x.narratives } : {}),
    ...(x.timing !== undefined ? { timing: x.timing ? { checks: x.timing.checks, forced: x.timing.forced } : null } : {}),
    ...(x.crowd !== undefined ? { crowdClaim: x.crowd } : {}),
    // It was written for the old stop.
    ...(x.stop_at_cluster !== undefined ? { stopAtCluster: x.stop_at_cluster } : ok.stop !== s.stop && s.stopAtCluster ? { stopAtCluster: null } : {}),
    // A new thesis or trigger is read again from scratch (it may lift a stale state).
    ...(x.thesis_id !== undefined || x.timing !== undefined ? { timingState: null } : {}),
    ...(recheck ? { check: null, checkDue: { at, why: "changed" as const } } : {}),
  };
  return event(next, at, o.by, `updated ${changed.join(", ") || "nothing"}${newTrade && s.read ? "; the read was for the old levels and is cleared" : ""}${recheck ? "; the checker reads it again" : ""}`);
}

export function annotateSetup(s: ManualSetup, raw: unknown, o: { now: number; by: string }): ManualSetup {
  const x = AnnotateSchema.parse(raw);
  const at = iso(o.now);
  let next: ManualSetup = { ...s, annotations: [...s.annotations, { at, by: o.by, kind: x.kind, text: x.text, view: x.view, veto: x.veto, sources: x.sources }].slice(-ANNOTATIONS_MAX) };
  next = event(next, at, o.by, `annotated (${x.kind}, ${x.view}${x.veto ? ", veto" : ""})`);
  if (x.hold) next = holdSetup(next, { now: o.now, by: o.by, reason: x.text.slice(0, 200) });
  return next;
}

/** The routine's (or his) structured read. Data only: it never changes the setup's state; the desk reads it at the trigger. */
export function readSetupWrite(s: ManualSetup, raw: unknown, o: { now: number; by: string; key?: string; forced?: ForcedFlow | null; forcedMaxAgeMin?: number }): ManualSetup {
  const x = ReadSchema.parse(raw);
  if (!LIVE_STATES.includes(s.state) && s.state !== "open") throw new SetupError(`setup ${s.id} is ${s.state}; a read goes on a live or open setup`);
  const at = iso(o.now);
  // Code's crowd for the setup's side, from the trapped-side map at write time. When it is fresh it decides
  // againstConsensus and checks the model's consensus line; without it the model's line stays, marked as the model's.
  const g = crowdGate(s.coin, s.side, o.forced ?? null, o.now, o.forcedMaxAgeMin ?? FORCED_MAX_AGE_DEFAULT_MIN, s.crowdClaim);
  const crowd = g.crowd ?? crowdRead(o.forced ?? null, s.side);
  const fresh = g.fresh && !!crowd;
  const modelAgainst = x.against_consensus ?? (x.consensus && x.consensus.side !== "none" && x.bias !== "neutral" ? x.consensus.side !== x.bias : null);
  const against = fresh ? crowd!.against : modelAgainst;
  // Every number the model prints is checked against what the server holds for this setup; unbacked ones are recorded.
  const unbacked = checkLines(
    [
      { line: "thesis", text: x.thesis },
      { line: "invalidation", text: x.invalidation },
      ...x.evidence.map((text, i) => ({ line: `evidence ${i + 1}`, text })),
      { line: "consensus", text: x.consensus?.evidence },
    ],
    readPayload(s, o.forced ?? null),
  );
  const read: SetupRead = {
    at, by: o.by, ...(o.key ? { byKey: o.key } : {}), verdict: x.verdict, bias: x.bias, thesis: x.thesis, invalidation: x.invalidation || null, evidence: x.evidence, sources: x.sources,
    consensus: x.consensus ?? null, againstConsensus: against,
    crowd, consensusBacked: fresh ? consensusBacked(x.consensus, crowd) : null, againstBy: against == null ? null : fresh ? "code" : "model",
    unbacked,
  };
  return event({ ...s, read }, at, o.by, `read: ${x.verdict}, ${x.bias}${unbacked.length ? `, ${unbacked.length} line(s) with an unbacked number` : ""}`);
}

/**
 * What the server holds for a setup when a read is written: the numbers a read's lines may cite. The setup's own levels
 * and caps, what code derives from them (distance from the nearest rung to the stop and each target in %, gross R:R
 * per target, R:R after each firm's fees), the trapped-side map for its coin (with each reading's raw value and the
 * watch's own evidence lines). Nothing here is fetched: no web page the model
 * read is a source, so a figure taken from one shows as unbacked.
 */
export function readPayload(s: ManualSetup, forced: ForcedFlow | null): unknown {
  const ref = s.entries.length ? nearestRung(s.side, s.entries) : (s.trigger?.level ?? null);
  const pct = (a: number, b: number) => (Math.abs(a - b) / b) * 100;
  const derived = ref
    ? {
        stopPct: pct(s.stop, ref),
        targetPct: s.targets.map((t) => pct(t, ref)),
        rr: s.targets.map((t) => Math.abs(t - ref) / Math.abs(ref - s.stop)),
        invalidationPct: s.invalidationLevel != null ? pct(s.invalidationLevel, ref) : null,
      }
    : null;
  return {
    setup: { entries: s.entries, stop: s.stop, targets: s.targets, trigger: s.trigger?.level ?? null, invalidationLevel: s.invalidationLevel ?? null, maxRiskPct: s.maxRiskPct, minRR: s.minRR },
    derived,
    edge: s.entries.length ? edgeOf({ side: s.side, entries: s.entries, stop: s.stop, targets: s.targets }) : null,
    forced,
  };
}

/** Whether a read may let an auto account send: not one written by the same agent key that armed the setup (or last set
 * its levels). One key alone never takes a trade from idea to order. */
export const readUnlocks = (s: Pick<ManualSetup, "armKey">, r: SetupRead | null): boolean => r != null && !(isAgentKey(r.byKey) && r.byKey === s.armKey);

/** The read if it is younger than maxAgeMin at `now`. */
export const freshRead = (s: Pick<ManualSetup, "read">, now: number, maxAgeMin: number): SetupRead | null =>
  s.read && now - Date.parse(s.read.at) <= maxAgeMin * 60_000 ? s.read : null;

export function holdSetup(s: ManualSetup, o: { now: number; by: string; reason: string }): ManualSetup {
  if (s.state !== "logged" && s.state !== "armed" && s.state !== "held") throw new SetupError(`setup ${s.id} is ${s.state}; only logged or armed setups can be held`);
  const at = iso(o.now);
  return event({ ...s, state: "held", hold: { at, by: o.by, reason: o.reason || "held" } }, at, o.by, `held: ${o.reason || "no reason given"}`);
}

/** Arming a plan the checker has not passed: an agent may not, the owner may. His yes to a dropped one is kept on it. */
function pastChecker(s: ManualSetup, o: { now: number; key?: string }): ManualSetup {
  if (s.plan && !s.conjecture && !s.targets.length) throw new SetupError(`${s.id} names no target: add the first level before arming it`);
  const g = planGate(s);
  if (!g) return s;
  if (isAgentKey(o.key)) throw new SetupError(`${s.id} waits: ${g.why}${g.waits === "owner" ? ". Only the owner arms it" : ""}`);
  return g.waits === "owner" ? { ...s, check: { ...s.check!, owner: { at: iso(o.now) } } } : s;
}

export function releaseSetup(was: ManualSetup, o: { now: number; by: string; key?: string }): ManualSetup {
  if (was.state !== "held") throw new SetupError(`setup ${was.id} is ${was.state}, not held`);
  const s = pastChecker(was, o);
  const at = iso(o.now);
  return event({ ...s, state: "armed", ...(o.key ? { armKey: o.key } : {}), hold: null, nearWakeAt: null, decision: null }, at, o.by, "released, armed");
}

export function armSetup(was: ManualSetup, o: { now: number; by: string; key?: string }): ManualSetup {
  if (was.state === "armed" && !(planGate(was)?.waits === "owner" && !isAgentKey(o.key))) return was;
  if (was.state !== "armed" && was.state !== "logged" && was.state !== "skipped") throw new SetupError(`setup ${was.id} is ${was.state}; only a logged or skipped setup can be armed (release a held one)`);
  const s = pastChecker(was, o);
  const at = iso(o.now);
  if (was.state === "armed") return event(s, at, o.by, "goes on over the checker's drop");
  return event({ ...s, state: "armed", ...(s.plan ? { needsPreview: true } : {}), ...(o.key ? { armKey: o.key } : {}), nearWakeAt: null, decision: null }, at, o.by, s === was ? "armed" : "armed over the checker's drop");
}

export function cancelSetup(s: ManualSetup, o: { now: number; by: string; reason: string; key?: string }): ManualSetup {
  if (s.state === "closed" || s.state === "cancelled" || s.state === "expired") throw new SetupError(`setup ${s.id} is already ${s.state}`);
  if (s.conjecture?.live && s.conjecture.live.phase === "resting") return { ...event({ ...s, conjecture: { ...s.conjecture, live: { ...s.conjecture.live, request: { at: iso(o.now), action: "cancel", reason: o.reason || "cancelled" } } } }, iso(o.now), o.by, `asked to cancel: ${o.reason || "no reason given"}`) };
  if (s.state === "open") throw new SetupError(`setup ${s.id} is open; report the exit with trade_close`);
  const at = iso(o.now);
  return event({ ...s, state: "cancelled", ...planOver(s, at, isAgentKey(o.key) ? "cancelled" : "dropped by the owner") }, at, o.by, `cancelled: ${o.reason || "no reason given"}`);
}

export function fillSetup(s: ManualSetup, raw: unknown, o: { now: number; by: string }): ManualSetup {
  const x = FillSchema.parse(raw);
  if (s.state === "closed" || s.state === "cancelled") throw new SetupError(`setup ${s.id} is ${s.state}`);
  const at = iso(o.now);
  return event({ ...s, state: "open", fill: { at, price: x.price, qty: x.qty ?? null, accountId: x.account ?? null, note: x.note } }, at, o.by, `filled at ${x.price}${x.qty ? ` x ${x.qty}` : ""}${x.account ? ` on ${x.account}` : ""}`);
}

export function closeSetup(s: ManualSetup, raw: unknown, o: { now: number; by: string }): ManualSetup {
  const x = CloseSchema.parse(raw);
  if (s.state !== "open") throw new SetupError(`setup ${s.id} is ${s.state}; report the fill (trade_fill) before the exit`);
  const at = iso(o.now);
  let pnl = x.pnl_usd ?? null;
  if (pnl == null && s.fill?.qty) pnl = Math.round((s.side === "long" ? x.price - s.fill.price : s.fill.price - x.price) * s.fill.qty * 100) / 100;
  return event({ ...s, state: "closed", close: { at, price: x.price, pnlUsd: pnl, resultPct: x.result_pct ?? null, note: x.note } }, at, o.by, `closed at ${x.price}${pnl != null ? ` (${pnl >= 0 ? "+" : ""}${pnl} USD)` : ""}`);
}

/** A trade he already took, logged open. */
export function logTrade(raw: unknown, o: { now: number; by: string; taken: ReadonlySet<string> }): ManualSetup {
  const x = LogTradeSchema.parse(raw);
  const long = x.side === "long";
  if (long ? x.stop >= x.fill_price : x.stop <= x.fill_price) throw new SetupError(`the stop must sit ${long ? "below" : "above"} the fill`);
  const at = iso(o.now);
  const s: ManualSetup = {
    id: setupId(o.now, o.taken), createdAt: at, updatedAt: at, by: o.by, state: "open", accounts: x.account ? [x.account] : [], coin: x.coin, side: x.side, orderType: "market",
    entries: [], stop: x.stop, targets: x.targets, trigger: null, expiresAt: null, maxRiskPct: null, minRR: null, rationale: x.rationale, invalidation: null, tags: x.tags,
    annotations: [], read: null, hold: null, preview: null, needsPreview: false, nearWakeAt: null, decision: null, fired: null,
    fill: { at, price: x.fill_price, qty: x.qty ?? null, accountId: x.account ?? null, note: "" }, close: null, events: [],
  };
  return event(s, at, o.by, `logged open at ${x.fill_price}`);
}

/** The price the setup waits for: its trigger, else a limit's nearest entry. Null for a market entry with no trigger. */
/** A limit's default trigger sits this far before its nearest entry, so the ladder goes in resting, not through the mid. */
export const TRIGGER_LEAD_PCT = 0.25;

export function triggerOf(s: ManualSetup): Trigger | null {
  if (s.trigger) return s.trigger;
  if (s.rest || !s.entries.length) return null;
  const k = TRIGGER_LEAD_PCT / 100;
  const r = (x: number) => Number(x.toPrecision(8));
  return s.side === "long" ? { op: "below", level: r(Math.max(...s.entries) * (1 + k)) } : { op: "above", level: r(Math.min(...s.entries) * (1 - k)) };
}

export const triggerMet = (t: Trigger | null, mid: number) => (t == null ? true : t.op === "below" ? mid <= t.level : mid >= t.level);

/** Average entry: the limit ladder's mean, or the mark for a market entry. */
export const avgEntry = (s: Pick<ManualSetup, "entries">, mid: number) => (s.entries.length ? s.entries.reduce((a, b) => a + b, 0) / s.entries.length : mid);

/** R:R to the first target from the average entry. */
export function rrOf(s: Pick<ManualSetup, "entries" | "stop" | "targets" | "side">, mid: number): number | null {
  const e = avgEntry(s, mid);
  const risk = Math.abs(e - s.stop);
  const t = s.targets[0];
  if (!(risk > 0) || t == null) return null;
  const reward = s.side === "long" ? t - e : e - t;
  return Math.round((reward / risk) * 100) / 100;
}

// ---------- the store ----------

/** One setup changed by `fn`; throws not_found. */
export async function changeSetup(kv: Kv, id: string, now: number, fn: (s: ManualSetup, doc: InboxDoc) => ManualSetup): Promise<ManualSetup> {
  return changeInbox(kv, now, (doc) => {
    const i = doc.items.findIndex((x) => x.id === id.trim().toUpperCase());
    if (i < 0) throw new SetupError(`no setup ${id}`, "not_found");
    const next = fn(doc.items[i]!, doc);
    if (next === doc.items[i]) return { doc: null, out: next };
    const items = doc.items.slice();
    items[i] = next;
    return { doc: { ...doc, items }, out: next };
  });
}

export async function addSetup(kv: Kv, now: number, make: (taken: ReadonlySet<string>) => ManualSetup): Promise<ManualSetup> {
  return changeInbox(kv, now, (doc) => {
    const s = make(new Set(doc.items.map((x) => x.id)));
    return { doc: { ...doc, items: [s, ...doc.items] }, out: s };
  });
}

/** A new setup replaces the live ones it names and every live one on the same coin, side and chart: they go to cancelled,
 * marked with the new id, so stale rungs never stay live next to the newer plan. Two things it never does: an agent's
 * setup never retires one the owner submitted or armed, and one that is only logged never retires an armed or held one
 * (unless the owner names it). What was named and kept is said on the new setup. Open trades are never touched (the
 * desk does not close positions). `only`: the submitter's one account; a setup that reaches any other stays. Pure: returns the items with the new setup first and the replaced ones changed. */
export function supersede(items: readonly ManualSetup[], s: ManualSetup, o: { now: number; by: string; only?: string }): { items: ManualSetup[]; replaced: string[] } {
  const named = new Set(s.replaces ?? []);
  const at = iso(o.now);
  const replaced: string[] = [];
  const kept: string[] = [];
  const agent = isAgentKey(s.submitKey);
  const rest = items.map((x) => {
    if (x.id === s.id || !LIVE_STATES.includes(x.state)) return x;
    // Two charts' setups on one coin and side are two setups. One with no chart is only told apart when the model wrote both.
    const other = !x.conjecture && (s.timeframe ?? null) !== (x.timeframe ?? null) && ((!!s.plan && !!x.plan) || (!!s.timeframe && !!x.timeframe));
    if (!named.has(x.id) && (other || !(x.coin === s.coin && x.side === s.side))) return x;
    if ((o.only && !(x.accounts.length === 1 && x.accounts[0]!.toLowerCase() === o.only)) || (agent && ownersOwn(x)) || (s.state !== "armed" && x.state !== "logged" && (agent || !named.has(x.id)))) {
      kept.push(x.id);
      return x;
    }
    replaced.push(x.id);
    return event({ ...x, state: "cancelled", replacedBy: s.id, ...planOver(x, at, `replaced by ${s.id}`) }, at, o.by, `replaced by ${s.id}`);
  });
  let s2: ManualSetup = replaced.length ? event({ ...s, replaces: replaced }, at, o.by, `replaces ${replaced.join(", ")}`) : { ...s, replaces: [] };
  if (kept.length) s2 = event(s2, at, "desk", `${kept.join(", ")} stay${kept.length === 1 ? "s" : ""} live: ${agent ? `the owner's, ${o.only ? "for another account, " : ""}or armed while this one is only logged` : "armed while this one is only logged"}`);
  return { items: [s2, ...rest], replaced };
}

/** Submit: add the setup and retire what it replaces, in one compare-and-set. */
export async function submitSetup(kv: Kv, now: number, by: string, make: (taken: ReadonlySet<string>) => ManualSetup, only?: string): Promise<ManualSetup> {
  return changeInbox(kv, now, (doc) => {
    const s = make(new Set(doc.items.map((x) => x.id)));
    // The model writing the same plan again changes nothing and wakes nobody.
    const same = s.plan ? doc.items.find((x) => LIVE_STATES.includes(x.state) && !x.conjecture && samePlan(x, s)) : undefined;
    if (same) return { doc: null, out: same };
    const r = supersede(doc.items, s, { now, by, only });
    return { doc: { ...doc, items: r.items }, out: r.items[0]! };
  });
}

export function listInbox(doc: InboxDoc, q: { state?: unknown; account?: unknown; coin?: unknown; limit?: unknown } = {}, modes: Record<string, AccountMode> = {}): { items: ManualSetup[]; total: number; modes: Record<string, AccountMode> } {
  const st = typeof q.state === "string" ? q.state.trim().toLowerCase() : "";
  const acct = typeof q.account === "string" ? q.account.trim().toLowerCase() : "";
  const c = typeof q.coin === "string" ? q.coin.trim().toUpperCase() : "";
  const n = Math.max(1, Math.min(INBOX_MAX, Number(q.limit) || 50));
  const items = doc.items.filter(
    (x) =>
      (!st || st === "all" || (st === "live" ? LIVE_STATES.includes(x.state) : x.state === st)) &&
      (!acct || !x.accounts.length || x.accounts.includes(acct)) &&
      (!c || x.coin === c),
  );
  return { items: items.slice(0, n), total: items.length, modes };
}

export async function setMode(kv: Kv, now: number, accountId: string, mode: AccountMode): Promise<Record<string, AccountMode>> {
  if (!ACCOUNT_MODES.includes(mode)) throw new SetupError(`mode must be one of ${ACCOUNT_MODES.join(", ")}`);
  if (!/^[a-z0-9][a-z0-9:._-]{0,79}$/i.test(accountId.trim())) throw new SetupError("give a desk account id (desk_accounts lists them)");
  try {
    return await setStoredMode(kv, now, accountId, mode);
  } catch (e) {
    throw new SetupError(e instanceof Error ? e.message : String(e), "conflict");
  }
}

export async function readInboxState(kv: Kv): Promise<InboxState> {
  const v = (await kv.get(INBOX_STATE_KEY)) as Partial<InboxState> | null;
  return { at: v?.at ?? null, accounts: Array.isArray(v?.accounts) ? v!.accounts! : [], lastReviewWakeAt: v?.lastReviewWakeAt ?? null };
}
