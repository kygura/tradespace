// The desk's tick, ported from propr-desk's agent (main.ts, run.ts, wake.ts, screen.ts, decide.ts, gate.ts, budget.ts)
// and retargeted at crypto evaluation accounts. Code does the cheap work on every poll: wake triggers from price moves
// against the 1h ATR, stops and targets in reach, unconfirmed tickets at their entry, fresh radar ideas and watch
// signals, an account's daily reset coming with risk open, the owner's fills, and an hourly review.
//
// Routine mode (the default, DESK_DECIDER unset or "routine"): no model is called from here. A wake goes on the signal
// queue as one `desk_wake` item (hard triggers high, soft medium) with the compact snapshot below, and the watch wakes the
// "tradespace events" routine with it through its API trigger: the thinking runs on the Claude plan, not API credits.
// The routine's take verdicts come back as sized tickets (src/desk/verdicts.ts).
//
// API mode (DESK_DECIDER=api and ANTHROPIC_API_KEY, both required): hard triggers go
// straight to the decider; soft ones ask the cheap screener first. Every call is paid into a per-UTC-day spend file
// with a cap (80%: only position triggers, 100%: none), a decisions-per-hour cap, and a fingerprint gate that skips a
// review when nothing material changed. Without an API key the tick runs rules-only: the radar's best fresh idea goes
// through the same guards and sizing as the decider's proposals, so the owner still gets alerts.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { BetaContentBlock, BetaMessageParam, BetaToolResultBlockParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { DAY } from "../journal/firms.ts";
import { estimateUsd, type LlmUsage } from "../llm-guard.ts";
import { FALLBACK_BETA, cachedSystem, type MessagesStream } from "../research/claude.ts";
import { SCREENER_SYSTEM, roomText, systemPrompt } from "./prompt.ts";
import { breachText } from "./alerts.ts";
import { dayStart, room } from "./risk.ts";
import { levelsInReach, thesisLevels } from "./levels.ts";
import { REFUSAL_REVIEW_SYSTEM, dutiesOf, dutyBlock, dutyRun } from "./duties.ts";
import { REVIEW_SYSTEM, parseVerdict } from "./cancel.ts";
import { DEFAULT_GUARDS, apiTools, makeTools, proposeOpen, radarText, runTool, stateText, windowsText, type DeskCtx, type DeskTool, type GuardCfg, type Radar } from "./tools.ts";
import type { AccountState, DeskAccount, Ticket } from "./types.ts";

const MIN = 60_000;
const HOUR = 3_600_000;

// ---------- config ----------

export interface LoopConfig {
  decider: DeskDecider;
  deciderModel: string;
  screenerModel: string;
  dailyBudgetUsd: number;
  /** Prices are polled this often; the radar (a scan) is re-read every scanMin. */
  pollSec: number;
  scanMin: number;
  /** A soft review at least this often; a review with nothing material changed is skipped for up to maxIdleMin. */
  reviewMin: number;
  maxIdleMin: number;
  /** A move of moveAtr x the 1h ATR since the last tick wakes (movePct without an ATR); twice that is a hard wake. */
  moveAtr: number;
  movePct: number;
  /** Price within nearAtr x the 1h ATR of a stop, target or ticket entry. */
  nearAtr: number;
  maxDecisionsPerHour: number;
  maxTurns: number;
  /** Wake this long before an account's daily reset when it has risk open. */
  resetWarnMin: number;
  /** Rules-only mode: radar ideas at or above this score are proposed. */
  minIdeaScore: number;
  guards: GuardCfg;
}

const numEnv = (env: Record<string, string | undefined>, k: string, d: number, min: number, max: number) => {
  const v = Number(env[k]?.trim() || NaN);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d;
};

/** Who decides on a wake. `routine` (default): no API call; the wake goes on the signal queue as a `desk_wake` item and
 * the watch wakes the Claude Code routine with it (subscription usage, no API credits). `api`: the old decider and
 * screener on the Anthropic API, only when DESK_DECIDER=api and ANTHROPIC_API_KEY are both set. `rules`: rules-only. */
export type DeskDecider = "routine" | "api" | "rules";
export const deskDecider = (env: Record<string, string | undefined>): DeskDecider => {
  const v = env.DESK_DECIDER?.trim().toLowerCase();
  return v === "api" || v === "rules" ? v : "routine";
};

export function loopConfig(env: Record<string, string | undefined>): LoopConfig {
  return {
    decider: deskDecider(env),
    deciderModel: env.DESK_DECIDER_MODEL?.trim() || "claude-opus-5-5",
    screenerModel: env.DESK_SCREENER_MODEL?.trim() || "claude-haiku-5-5",
    dailyBudgetUsd: numEnv(env, "DESK_DAILY_BUDGET_USD", 5, 0, 200),
    pollSec: numEnv(env, "DESK_POLL_SECONDS", 60, 10, 900),
    scanMin: numEnv(env, "DESK_SCAN_MINUTES", 30, 5, 240),
    reviewMin: numEnv(env, "DESK_REVIEW_MINUTES", 60, 10, 720),
    maxIdleMin: numEnv(env, "DESK_MAX_IDLE_MINUTES", 240, 30, 1440),
    moveAtr: numEnv(env, "DESK_MOVE_ATR", 1.5, 0.5, 10),
    movePct: numEnv(env, "DESK_MOVE_PCT", 2, 0.3, 20),
    nearAtr: numEnv(env, "DESK_NEAR_ATR", 0.3, 0.05, 3),
    maxDecisionsPerHour: numEnv(env, "DESK_MAX_DECISIONS_PER_HOUR", 4, 1, 30),
    maxTurns: numEnv(env, "DESK_MAX_TURNS", 12, 2, 40),
    resetWarnMin: numEnv(env, "DESK_RESET_WARN_MINUTES", 45, 5, 240),
    minIdeaScore: numEnv(env, "DESK_MIN_IDEA_SCORE", 3, 0, 100),
    guards: {
      minStopAtr: numEnv(env, "DESK_MIN_STOP_ATR", DEFAULT_GUARDS.minStopAtr, 0.5, 10),
      maxStopPct: numEnv(env, "DESK_MAX_STOP_PCT", DEFAULT_GUARDS.maxStopPct, 1, 30),
      maxEntriesPerDay: numEnv(env, "DESK_MAX_ENTRIES_PER_DAY", DEFAULT_GUARDS.maxEntriesPerDay, 0, 10),
      cooldownMin: numEnv(env, "DESK_COOLDOWN_MINUTES", DEFAULT_GUARDS.cooldownMin, 0, 2880),
      limitTtlMin: numEnv(env, "DESK_LIMIT_TTL_MINUTES", DEFAULT_GUARDS.limitTtlMin, 10, 720),
      marketTtlMin: numEnv(env, "DESK_MARKET_TTL_MINUTES", DEFAULT_GUARDS.marketTtlMin, 5, 60),
      maxEntryAwayPct: numEnv(env, "DESK_MAX_ENTRY_AWAY_PCT", DEFAULT_GUARDS.maxEntryAwayPct, 0.5, 20),
    },
  };
}

// ---------- spend ledger ----------

export type BudgetMode = "ok" | "restricted" | "exhausted";
/** ok below 80% of the cap, restricted from 80%, exhausted from 100%. */
export const budgetMode = (spent: number, cap: number): BudgetMode => (spent >= cap ? "exhausted" : spent >= 0.8 * cap ? "restricted" : "ok");

export interface SpendState {
  day: string;
  usd: number;
  calls: number;
  screens: number;
  decisions: number;
  entriesToday: number;
  /** When the decider last ran, for the hourly cap (pruned to the last hour). */
  decisionTimes: number[];
  lastReviewAt: number | null;
  /** Wake keys already handled (radar ideas, signals, resets) -> when; kept a day. */
  seen: Record<string, number>;
  lastEval: Fingerprint | null;
  mode: BudgetMode;
  /** The file was unreadable: treated as spent until this time (fails closed, never silently $0). */
  corruptUntil: number | null;
}

const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);
const freshSpend = (t: number, keep?: SpendState): SpendState => ({
  day: utcDay(t), usd: 0, calls: 0, screens: 0, decisions: 0, entriesToday: 0,
  decisionTimes: keep?.decisionTimes ?? [], lastReviewAt: keep?.lastReviewAt ?? null, seen: keep?.seen ?? {}, lastEval: keep?.lastEval ?? null, mode: keep?.mode ?? "ok", corruptUntil: keep?.corruptUntil ?? null,
});

export function writeJson(file: string, v: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(v));
  renameSync(tmp, file);
}

/** Spend and the loop's memory per UTC day, persisted in `file` (null: memory only). Midnight UTC resets the counters. */
export function createSpend(file: string | null, now: () => number = Date.now) {
  let s = freshSpend(now());
  if (file && existsSync(file)) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as SpendState;
      if (typeof raw.day !== "string" || !Number.isFinite(raw.usd)) throw new Error("not a spend file");
      s = { ...s, ...raw };
    } catch {
      renameSync(file, `${file}.corrupt-${now()}`);
      s.corruptUntil = (Math.floor(now() / DAY) + 1) * DAY;
    }
  }
  const save = () => { try { if (file) writeJson(file, s); } catch (e) { console.error("could not save spend:", (e as Error).message); } };
  const roll = () => { if (s.day !== utcDay(now())) s = freshSpend(now(), s); };
  if (s.corruptUntil) save();
  const closed = () => s.corruptUntil !== null && now() < s.corruptUntil;
  return {
    get state(): Readonly<SpendState> { roll(); return s; },
    mode(cap: number): BudgetMode { roll(); return closed() ? "exhausted" : budgetMode(s.usd, cap); },
    /** Record the mode; true when it changed (journal it once). */
    noteMode(m: BudgetMode): boolean { if (s.mode === m) return false; s.mode = m; save(); return true; },
    add(usd: number, kind: "screen" | "decide") { roll(); s.usd += usd; s.calls++; if (kind === "screen") s.screens++; save(); },
    decided() { roll(); const t = now(); s.decisions++; s.decisionTimes = [...s.decisionTimes.filter((x) => t - x < HOUR), t]; save(); },
    reviewed() { s.lastReviewAt = now(); save(); },
    setEval(fp: Fingerprint) { s.lastEval = fp; save(); },
    markSeen(keys: string[]) {
      const t = now();
      for (const k of Object.keys(s.seen)) if (t - s.seen[k]! > DAY) delete s.seen[k];
      for (const k of keys) s.seen[k] = t;
      if (keys.length) save();
    },
    entries: {
      today: () => { roll(); return s.entriesToday; },
      reserve: (max: number) => { roll(); if (s.entriesToday >= max) return false; s.entriesToday++; save(); return true; },
      release: () => { roll(); s.entriesToday = Math.max(0, s.entriesToday - 1); save(); },
    },
  };
}
export type Spend = ReturnType<typeof createSpend>;

// ---------- fingerprint gate ----------

/** What the last LLM evaluation looked at. */
export interface Fingerprint { at: number; book: string; held: string[]; mids: Record<string, number>; thesis: string; ideas: string }
export const MATERIAL_ATR = 0.5; // a move of this many 1h ATRs on a coin held or ticketed is material
export const RESTART_MIN = 20; // a restart this soon after an evaluation, with the same book, costs nothing

const djb2 = (s: string) => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return String(h >>> 0); };

/** Positions, unconfirmed tickets and balances: changes when the owner reports a fill or the desk sends a ticket. */
export const bookKey = (states: AccountState[]) =>
  states.map((s) => [s.accountId, s.balance, ...s.positions.map((p) => `${p.id}:${p.qty}:${p.stop}`), ...s.pending.filter((t) => t.status === "sent").map((t) => t.id)].join(",")).sort().join("|");

export const heldCoins = (states: AccountState[]) => [...new Set(states.flatMap((s) => [...s.positions.map((p) => p.coin), ...s.pending.flatMap((t) => (t.intent.kind === "open" ? [t.intent.coin] : []))]))].sort();

export function fingerprint(i: { now: number; states: AccountState[]; mids: Record<string, number>; thesis: string; radar: Radar | null }): Fingerprint {
  const ideas = (i.radar?.ideas ?? []).map((x) => `${x.coin}:${x.side}:${x.setup}`).sort().join("|");
  return { at: i.now, book: bookKey(i.states), held: heldCoins(i.states), mids: { ...i.mids }, thesis: djb2(i.thesis), ideas };
}

const hhmm = (t: number) => new Date(t).toISOString().slice(11, 16) + "Z";

/** Why the LLM can be skipped, or null. A review-only wake is skipped when nothing material changed since the last
 * evaluation (book, thesis, radar ideas, a move of MATERIAL_ATR on a held coin) and maxIdleMin has not passed; a
 * startup is skipped when the last evaluation was under RESTART_MIN ago with the same book. */
export function skipReason(prev: Fingerprint | null, cur: Fingerprint, o: { kinds: TriggerKind[]; maxIdleMin: number; atr: Record<string, number | null | undefined>; movePct: number }): string | null {
  if (!prev || !o.kinds.length) return null;
  if (o.kinds.every((k) => k === "startup")) return cur.at - prev.at < RESTART_MIN * MIN && prev.book === cur.book ? `restart: book unchanged since ${hhmm(prev.at)}` : null;
  if (o.kinds.some((k) => k !== "review") || cur.at - prev.at >= o.maxIdleMin * MIN) return null;
  if (prev.book !== cur.book || prev.thesis !== cur.thesis || prev.ideas !== cur.ideas) return null;
  for (const c of cur.held) {
    const [from, to, a] = [prev.mids[c], cur.mids[c], o.atr[c]];
    if (!from || !to) continue;
    if (a ? Math.abs(to - from) >= MATERIAL_ATR * a : (Math.abs(to - from) / from) * 100 >= o.movePct) return null;
  }
  return `no material change since ${hhmm(prev.at)}`;
}

// ---------- wake triggers ----------

export type TriggerKind = "startup" | "manual" | "fill" | "bigmove" | "move" | "stop" | "nostop" | "target" | "entry" | "runaway" | "radar" | "signal" | "reset" | "review" | "thesis" | "level" | "session" | "chase" | "breakeven" | "liquidation" | "flip";
export interface Trigger { tier: "hard" | "soft"; kind: TriggerKind; key: string; reason: string; /** The coin it is about, when one. */ coin?: string }
/** Hard triggers about open risk: they run even at the hourly cap and at 80% of the budget. */
const EXEMPT = new Set<TriggerKind>(["manual", "fill", "stop", "nostop", "target"]);
/** Kinds handled once: their keys are remembered so the same idea, signal or reset does not wake twice. */
const ONCE = new Set<TriggerKind>(["radar", "signal", "reset", "thesis", "session", "flip"]);

export interface Snap { at: number; mids: Record<string, number>; book: string }
export interface WakeIn {
  cfg: Pick<LoopConfig, "moveAtr" | "movePct" | "nearAtr" | "reviewMin" | "resetWarnMin" | "minIdeaScore">;
  last: Snap;
  cur: Snap;
  atr: Record<string, number | null | undefined>;
  accounts: DeskAccount[];
  states: AccountState[];
  radar: Radar | null;
  seen: Readonly<Record<string, number>>;
  /** Levels already announced (stop / target / entry in reach); re-armed once price is 3x nearAtr away. Mutated. */
  armed: Set<string>;
  lastReviewAt: number | null;
  /** HTF / LTF thesis documents due a rewrite (frames.ts dueKeys): one soft wake per frame per cadence window. */
  thesisDue?: ReadonlyArray<{ key: string; reason: string }>;
  /** Coins in a quiet regime (wakes.ts): their move threshold doubles. */
  quiet?: ReadonlySet<string>;
  /** Triggers computed elsewhere (thesis level approaches, session reacts, narrative flips), appended as they are. */
  extra?: readonly Trigger[];
}

const sig = (x: number, d = 6) => String(Number(x.toPrecision(d)));

/** Everything that wants a look this poll. */
export function wakeTriggers(i: WakeIn): Trigger[] {
  const out: Trigger[] = [];
  const now = i.cur.at;
  const near = (coin: string, px: number) => (i.atr[coin] ?? px * 0.003) * i.cfg.nearAtr;
  if (i.cur.book !== i.last.book) out.push({ tier: "hard", kind: "fill", key: `fill:${i.cur.book}`, reason: "the book changed (a fill, close or balance the owner reported)" });

  const watch = new Set(["BTC", ...heldCoins(i.states), ...(i.radar?.ideas ?? []).map((x) => x.coin)]);
  for (const c of watch) {
    const [from, to, a] = [i.last.mids[c], i.cur.mids[c], i.atr[c]];
    if (!from || !to) continue;
    const d = Math.abs(to - from), th = (a ? i.cfg.moveAtr * a : (from * i.cfg.movePct) / 100) * (i.quiet?.has(c) ? 2 : 1);
    const txt = `${c} ${to > from ? "+" : "-"}${((d / from) * 100).toFixed(2)}% (${a ? `${(d / a).toFixed(1)} ATR` : "no ATR"}) since ${hhmm(i.last.at)}`;
    if (d >= 2 * th) out.push({ tier: "hard", kind: "bigmove", key: `bigmove:${c}`, reason: `big move: ${txt}`, coin: c });
    else if (d >= th) out.push({ tier: "soft", kind: "move", key: `move:${c}`, reason: `move: ${txt}`, coin: c });
  }

  const level = (key: string, coin: string, px: number, mark: number, t: Trigger) => {
    const d = Math.abs(mark - px), n = near(coin, px);
    if (d > 3 * n) i.armed.delete(key);
    else if (d <= n && !i.armed.has(key)) { i.armed.add(key); out.push(t); }
  };
  for (const s of i.states) {
    for (const p of s.positions) {
      const m = i.cur.mids[p.coin];
      if (!m) continue;
      if (p.stop == null) {
        const key = `nostop:${p.id}`;
        if (!i.armed.has(key)) { i.armed.add(key); out.push({ tier: "hard", kind: "nostop", key, reason: `${s.accountId} ${p.coin} ${p.side} ${p.id} has NO stop` }); }
      } else level(`stop:${p.id}:${p.stop}`, p.coin, p.stop, m, { tier: "hard", kind: "stop", key: `stop:${p.id}:${p.stop}`, reason: `${s.accountId} ${p.coin} ${p.side} ${p.id} at ${sig(m)} is near its stop ${sig(p.stop)}` });
      if (p.target != null) level(`target:${p.id}:${p.target}`, p.coin, p.target, m, { tier: "hard", kind: "target", key: `target:${p.id}:${p.target}`, reason: `${s.accountId} ${p.coin} ${p.side} ${p.id} at ${sig(m)} is near its target ${sig(p.target)}` });
    }
    for (const t of s.pending) {
      if (t.status !== "sent" || t.intent.kind !== "open") continue;
      const m = i.cur.mids[t.intent.coin];
      if (!m) continue;
      level(`entry:${t.id}`, t.intent.coin, t.intent.entry, m, { tier: "soft", kind: "entry", coin: t.intent.coin, key: `entry:${t.id}`, reason: `ticket ${t.id} ${t.intent.side} ${t.intent.coin}: price ${sig(m)} is at the entry ${sig(t.intent.entry)}` });
      // A resting entry the market ran away from (ported from propr-desk's "missed fill"): 1 ATR past the entry in the
      // trade's own direction, once per ticket until price comes back within half an ATR.
      const a1 = i.atr[t.intent.coin] ?? t.intent.entry * 0.005, away = t.intent.side === "long" ? m - t.intent.entry : t.intent.entry - m;
      const rk = `runaway:${t.id}`;
      if (away < 0.5 * a1) i.armed.delete(rk);
      else if (away >= a1 && !i.armed.has(rk)) { i.armed.add(rk); out.push({ tier: "soft", kind: "runaway", coin: t.intent.coin, key: rk, reason: `ticket ${t.id} ${t.intent.side} ${t.intent.coin}: price ${sig(m)} ran ${(away / a1).toFixed(1)} ATR past the unfilled entry ${sig(t.intent.entry)} (cancel, move or keep)` }); }
    }
    const a = i.accounts.find((x) => x.id === s.accountId);
    if (a && (s.positions.length || s.pending.length)) {
      const next = dayStart(now, a.rules.resetOffsetMin) + DAY;
      const key = `reset:${a.id}:${next}`;
      if (next - now <= i.cfg.resetWarnMin * MIN && !i.seen[key]) out.push({ tier: "hard", kind: "reset", key, reason: `${a.id} daily reset in ${Math.round((next - now) / MIN)}m with risk open` });
    }
  }

  for (const x of i.radar?.ideas ?? []) {
    const key = `idea:${x.coin}:${x.side}:${x.setup}`;
    if (x.score >= i.cfg.minIdeaScore && !x.repeat && !i.seen[key]) out.push({ tier: "soft", kind: "radar", coin: x.coin, key, reason: `radar: ${x.coin} ${x.side} ${x.setup} score ${x.score.toFixed(1)} R:R ${x.rr.toFixed(1)}` });
  }
  for (const x of i.radar?.signals ?? []) {
    const key = `signal:${x.id}`;
    if (x.severity !== "low" && !i.seen[key]) out.push({ tier: "soft", kind: "signal", coin: x.coin || undefined, key, reason: `signal: ${x.coin} ${x.kind} ${x.text.slice(0, 80)}` });
  }
  for (const x of i.thesisDue ?? []) if (!i.seen[x.key]) out.push({ tier: "soft", kind: "thesis", key: x.key, reason: x.reason });
  out.push(...(i.extra ?? []));
  if (i.lastReviewAt === null || now - i.lastReviewAt >= i.cfg.reviewMin * MIN) out.push({ tier: "soft", kind: "review", key: "review", reason: `review (${i.cfg.reviewMin}m backstop)` });
  return out;
}

/** Soft triggers on a coin in a quiet regime with nothing held are dropped; the rest pass the debounce gate (wakes.ts).
 * Hard triggers always pass. */
export function gateTriggers(t: Trigger[], o: { quiet: ReadonlySet<string>; held: ReadonlySet<string>; gate: { evaluate: (soft: Trigger[], now: number, cfg: { softPersist: number; softCooldownMin: number }) => { fire: Trigger[] } }; now: number; tuning: { softPersist: number; softCooldownMin: number } }): Trigger[] {
  const hard = t.filter((x) => x.tier === "hard");
  const soft = t.filter((x) => x.tier === "soft" && !(x.coin && o.quiet.has(x.coin) && !o.held.has(x.coin)));
  return [...hard, ...o.gate.evaluate(soft, o.now, o.tuning).fire];
}

export interface Route { run: "decider" | "screen" | null; why: string; dropped?: boolean }

/** Who looks at this wake. Exhausted budget: nobody. Restricted (80%+): only hard triggers about open risk. Hard
 * triggers go to the decider, unless the hourly cap is hit and none is about open risk (dropped: retried next wake).
 * Soft ones go to the screener while the budget is ok and the cap has room. */
export function route(t: Trigger[], mode: BudgetMode, decisionTimes: number[], now: number, maxPerHour: number): Route {
  if (mode === "exhausted") return { run: null, why: "budget exhausted" };
  const capHit = decisionTimes.filter((x) => now - x < HOUR).length >= maxPerHour;
  const hard = t.filter((x) => x.tier === "hard" && (mode === "ok" || EXEMPT.has(x.kind)));
  if (hard.length) {
    const why = hard.map((x) => x.reason).join("; ");
    return capHit && !hard.some((x) => EXEMPT.has(x.kind)) ? { run: null, why, dropped: true } : { run: "decider", why };
  }
  const soft = t.filter((x) => x.tier === "soft");
  if (soft.length && mode === "ok" && !capHit) return { run: "screen", why: soft.map((x) => x.reason).join("; ") };
  return { run: null, why: soft.map((x) => x.reason).join("; ") || "nothing" };
}

// ---------- model calls ----------

const textOf = (content: BetaContentBlock[]) => content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();

/** The screener's JSON verdict, tolerant of text around it; null when unreadable. */
export function parseScreen(text: string): { escalate: boolean; reason: string } | null {
  const raw = text.match(/\{[\s\S]*\}/)?.[0];
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { escalate?: unknown; reason?: unknown };
    return typeof v.escalate === "boolean" ? { escalate: v.escalate, reason: String(v.reason ?? "").slice(0, 200) } : null;
  } catch {
    return null;
  }
}

export type Pay = (model: string, usage: LlmUsage | null | undefined, kind: "screen" | "decide") => number;

export async function screen(call: MessagesStream, model: string, snapshot: string, pay: Pay): Promise<{ escalate: boolean; reason: string } | null> {
  try {
    const m = await call({ model, max_tokens: 300, system: SCREENER_SYSTEM, messages: [{ role: "user", content: snapshot }] });
    pay(m.model ?? model, m.usage, "screen");
    return parseScreen(textOf(m.content));
  } catch (e) {
    console.error("screener failed:", (e as Error).message);
    return null;
  }
}

export interface DeciderRun { text: string; turns: number; stop: string }

/** The decider's tool loop: call, run the tool uses, send the results back, until it stops asking or the turn cap or
 * the budget ends it. Each turn is paid as it lands. */
export async function runDecider(call: MessagesStream, o: { model: string; system: string; user: string; tools: DeskTool[]; maxTurns: number; pay: Pay; budgetOk: () => boolean }): Promise<DeciderRun> {
  const messages: BetaMessageParam[] = [{ role: "user", content: o.user }];
  const tools = apiTools(o.tools);
  let text = "";
  for (let turn = 1; turn <= o.maxTurns; turn++) {
    const m = await call({ model: o.model, max_tokens: 8000, system: cachedSystem(o.system), tools, messages, betas: [FALLBACK_BETA], fallbacks: "default" });
    o.pay(m.model ?? o.model, m.usage, "decide");
    text = textOf(m.content) || text;
    if (m.stop_reason !== "tool_use") return { text, turns: turn, stop: m.stop_reason ?? "end_turn" };
    messages.push({ role: "assistant", content: m.content });
    const results: BetaToolResultBlockParam[] = [];
    for (const b of m.content) {
      if (b.type !== "tool_use") continue;
      const r = await runTool(o.tools, b.name, b.input);
      results.push({ type: "tool_result", tool_use_id: b.id, content: r.content, is_error: r.isError });
    }
    messages.push({ role: "user", content: results });
    if (!o.budgetOk()) return { text, turns: turn, stop: "budget" };
  }
  return { text, turns: o.maxTurns, stop: "max_turns" };
}

// ---------- the tick ----------

export interface LoopDeps {
  cfg: LoopConfig;
  ctx: DeskCtx;
  spend: Spend;
  /** null: no API key, rules-only. */
  call: MessagesStream | null;
  thesis: () => string;
  journalTail: (n: number) => string;
  /** Dry run: rules-only ideas tried now are not remembered, so the real loop still alerts them. */
  dry?: boolean;
  /** Routine mode: puts one `desk_wake` item on the signal queue; false when it could not. Absent: logged only. */
  wake?: (w: DeskWake) => Promise<boolean>;
  /** Routine mode with the desk dry: each tick also logs the best fresh radar idea as a rules setup (no model, nothing
   * sent), so the setups log keeps filling while the routine reads the market and writes the thesis. */
  postIdeas?: boolean;
}

/** One routine-mode wake: what the queue item carries. */
export interface DeskWake { id: string; severity: "low" | "medium" | "high"; text: string; detail: { triggers: Trigger[]; snapshot: string } }

export interface TickResult { ran: "decider" | "screen" | "rules" | "routine" | "skip" | "none"; why: string; costUsd: number; text?: string; dropped?: boolean }

const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** The compact picture the screener reads. */
export function snapshotText(i: { now: number; why: string; accounts: DeskAccount[]; states: AccountState[]; mids: Record<string, number>; radar: Radar | null; thesis: string; lastLine: string; budget: string; windows?: string; extra?: string[] }): string {
  return cut([
    `${new Date(i.now).toISOString().slice(0, 16).replace("T", " ")}Z woke: ${cut(i.why, 400)} | ${i.budget}`,
    ...(i.windows ? [cut(i.windows, 900)] : []),
    ...(i.extra ?? []).map((x) => cut(x, 900)),
    roomText(i.accounts, i.states, i.mids, i.now),
    i.radar ? radarText(i.radar, 5) : "radar unavailable",
    `thesis: ${cut(i.thesis.replace(/\s+/g, " "), 800)}`,
    `last journal: ${cut(i.lastLine, 300)}`,
  ].join("\n"), 7000);
}

/** Rules-only: the best fresh radar idea at or above the score bar, as a limit at the better of its entry and the mid. */
export async function rulesOnly(ctx: DeskCtx, radar: Radar, seen: Readonly<Record<string, number>>, minScore: number): Promise<{ lines: string[]; keys: string[] }> {
  const mids = await ctx.market.mids();
  const fresh = radar.ideas.filter((x) => x.score >= minScore && !x.repeat && !seen[`idea:${x.coin}:${x.side}:${x.setup}`]).sort((a, b) => b.score - a.score);
  const lines: string[] = [], keys: string[] = [];
  for (const x of fresh) {
    keys.push(`idea:${x.coin}:${x.side}:${x.setup}`);
    const mid = mids[x.coin] ?? x.entry;
    const entry = x.side === "long" ? Math.min(x.entry, mid) : Math.max(x.entry, mid);
    const r = await proposeOpen(ctx, { coin: x.coin, side: x.side, orderType: "limit", entry, stop: x.stop, targets: [x.target], setup: x.setup, reason: `rules-only ${x.setup} score ${x.score.toFixed(1)}: ${x.thesis.slice(0, 200)}`, trigger: `radar idea ${x.setup} score ${x.score.toFixed(1)} (R:R ${x.rr.toFixed(1)})${x.signals.length ? `: ${x.signals.slice(0, 3).map((g) => g.text).join("; ")}` : ""}`, ...(x.invalidation ? { invalidation: x.invalidation } : {}) });
    lines.push(`${x.coin} ${x.side}: ${r}`);
    if (!r.startsWith("REFUSED")) break; // one proposal per tick
  }
  return { lines, keys };
}

/** Kinds the routine hears about only while risk is open (a position or an unconfirmed ticket): on a flat book the
 * hourly review backstop and a restart would wake it all day for nothing. */
const ROUTINE_FLAT_SKIP = new Set<TriggerKind>(["review", "startup"]);

/** Routine mode, pure: which triggers become a queue item and at what severity, or why none does. Watch signals
 * (`signal`) are already on the queue and wake the routine through the watch, so they are only marked seen. Hard
 * triggers are high, soft ones medium. A wake with nothing material changed since the last one is skipped like the
 * decider's (fingerprint gate), and at most maxPerHour items go per hour, triggers about open risk exempt. */
export function routinePlan(t: Trigger[], o: { riskOpen: boolean; skip: string | null; wakeTimes: number[]; now: number; maxPerHour: number }): { send: Trigger[]; severity: DeskWake["severity"]; why: string } | { send: null; why: string } {
  const live = t.filter((x) => x.kind !== "signal" && (o.riskOpen || !ROUTINE_FLAT_SKIP.has(x.kind)));
  if (!live.length) return { send: null, why: t.length ? "routine: only watch signals or a flat-book review (the watch handles those)" : "nothing" };
  const exempt = live.some((x) => EXEMPT.has(x.kind));
  if (o.skip && !exempt) return { send: null, why: `routine: ${o.skip}` };
  if (!exempt && o.wakeTimes.filter((x) => o.now - x < HOUR).length >= o.maxPerHour) return { send: null, why: `routine: ${o.maxPerHour} desk wakes in the last hour` };
  const severity = live.some((x) => x.tier === "hard") ? "high" : "medium";
  return { send: live, severity, why: live.map((x) => x.reason).join("; ") };
}

async function routineTick(d: LoopDeps, triggers: Trigger[], o: { now: number; mids: Record<string, number>; radar: Radar | null; onceKeys: string[] }): Promise<TickResult> {
  const { ctx, cfg, spend } = d;
  const states = ctx.book.states();
  const riskOpen = states.some((s) => s.positions.length || s.pending.length);
  const atr = Object.fromEntries(Object.entries(o.radar?.features ?? {}).map(([c, f]) => [c, f.atr1h]));
  const fp = fingerprint({ now: o.now, states, mids: o.mids, thesis: d.thesis(), radar: o.radar });
  const skip = skipReason(spend.state.lastEval, fp, { kinds: triggers.map((t) => t.kind), maxIdleMin: cfg.maxIdleMin, atr, movePct: cfg.movePct });
  const plan = routinePlan(triggers, { riskOpen, skip, wakeTimes: spend.state.decisionTimes, now: o.now, maxPerHour: cfg.maxDecisionsPerHour });
  // Before the wake keys are marked seen: a radar wake and the rules setup are the same idea.
  // A dry rules setup is for him to review, not an entry: it does not use up the day's entry cap the routine's takes need.
  const review: DeskCtx = { ...ctx, entries: { today: () => ctx.entries.today(), reserve: () => true, release: () => {} } };
  const rules = d.postIdeas && o.radar ? await rulesOnly(review, o.radar, spend.state.seen, cfg.minIdeaScore) : null;
  if (rules?.lines.length) ctx.journal(`RULES-ONLY setup: ${rules.lines.join(" || ")}`);
  if (!d.dry) spend.markSeen([...o.onceKeys, ...(rules?.keys ?? [])]);
  spend.reviewed();
  if (!plan.send) return { ran: rules?.lines.length ? "rules" : "none", why: rules?.lines.length ? `${plan.why}; rules setup logged` : plan.why, costUsd: 0, ...(rules?.lines.length ? { text: rules.lines.join("\n") } : {}) };
  const windows = await windowsText(ctx, o.radar);
  const reach = levelsInReach(thesisLevels(ctx.thesisDocs?.().join("\n\n") ?? "", o.mids), o.mids, atr);
  const flow = ctx.flow ? await ctx.flow(heldCoins(states)).catch(() => null) : null;
  const snapshot = snapshotText({ now: o.now, why: plan.why, accounts: ctx.accounts, states, mids: o.mids, radar: o.radar, thesis: d.thesis(), lastLine: d.journalTail(1), budget: "routine mode: no API spend", windows, extra: [reach, flow].filter((x): x is string => !!x) });
  const w: DeskWake = { id: `desk-wake-${new Date(o.now).toISOString().slice(0, 16).replace(/[-:]/g, "")}`, severity: plan.severity, text: `desk wake (${plan.severity}): ${cut(plan.why, 600)}`, detail: { triggers: plan.send, snapshot } };
  const sent = !d.dry && d.wake ? await d.wake(w) : false;
  if (!d.dry) { spend.decided(); spend.setEval(fp); }
  ctx.journal(`ROUTINE WAKE ${plan.severity}${sent ? "" : d.dry ? " [dry, not queued]" : " [NOT queued]"}: ${cut(plan.why, 300)}`);
  return { ran: "routine", why: plan.why, costUsd: 0, text: snapshot };
}

export async function tick(d: LoopDeps, triggers: Trigger[]): Promise<TickResult> {
  const { ctx, cfg, spend } = d;
  const now = ctx.now();
  const why = triggers.map((t) => t.reason).join("; ");
  const onceKeys = triggers.filter((t) => ONCE.has(t.kind)).map((t) => t.key);
  const [mids, radar] = await Promise.all([ctx.market.mids(), ctx.market.radar().catch(() => null)]);

  if (cfg.decider === "routine") return routineTick(d, triggers, { now, mids, radar, onceKeys });
  if (!d.call) {
    spend.reviewed();
    if (!radar) return { ran: "none", why: "rules-only: radar unavailable", costUsd: 0 };
    const r = await rulesOnly(ctx, radar, spend.state.seen, cfg.minIdeaScore);
    if (!d.dry) spend.markSeen([...onceKeys, ...r.keys]);
    if (r.lines.length) ctx.journal(`RULES-ONLY (${why}): ${r.lines.join(" || ")}`);
    return { ran: "rules", why, costUsd: 0, text: r.lines.join("\n") };
  }
  const call = d.call;

  const mode = spend.mode(cfg.dailyBudgetUsd);
  const budget = `LLM spend $${spend.state.usd.toFixed(3)} of $${cfg.dailyBudgetUsd} today (${mode})`;
  if (spend.noteMode(mode)) ctx.journal(`BUDGET ${mode}: ${budget}`);
  const states = ctx.book.states();
  const thesis = d.thesis();
  const atr = Object.fromEntries(Object.entries(radar?.features ?? {}).map(([c, f]) => [c, f.atr1h]));
  const fp = () => fingerprint({ now: ctx.now(), states: ctx.book.states(), mids, thesis: d.thesis(), radar });
  const skip = skipReason(spend.state.lastEval, fp(), { kinds: triggers.map((t) => t.kind), maxIdleMin: cfg.maxIdleMin, atr, movePct: cfg.movePct });
  if (skip) {
    spend.reviewed();
    console.log(`${new Date(now).toISOString()} skip: ${skip}`);
    return { ran: "skip", why: skip, costUsd: 0 };
  }

  const windows = await windowsText(ctx, radar);
  let spent = 0;
  const pay: Pay = (model, usage, kind) => {
    const c = estimateUsd(model, usage);
    spent += c;
    spend.add(c, kind);
    return c;
  };
  const r = route(triggers, mode, spend.state.decisionTimes, now, cfg.maxDecisionsPerHour);
  let reason = r.why;
  const reach = levelsInReach(thesisLevels(ctx.thesisDocs?.().join("\n\n") ?? "", mids), mids, atr);
  const flow = r.run && ctx.flow ? await ctx.flow(heldCoins(states)).catch(() => null) : null;
  if (r.run === "screen") {
    const snap = snapshotText({ now, why, accounts: ctx.accounts, states, mids, radar, thesis, lastLine: d.journalTail(1), budget, windows, extra: [reach, flow].filter((x): x is string => !!x) });
    const v = await screen(call, cfg.screenerModel, snap, pay);
    spend.reviewed();
    spend.setEval(fp());
    spend.markSeen(onceKeys);
    if (!v?.escalate) {
      console.log(`${new Date(now).toISOString()} screener: hold${v?.reason ? ` (${v.reason})` : ""} [${cut(why, 200)}]`);
      return { ran: "screen", why: v?.reason ?? "unreadable screener answer", costUsd: spent };
    }
    reason = `screener: ${v.reason} (${cut(why, 300)})`;
  } else if (r.run === null) {
    if (!r.dropped) spend.markSeen(onceKeys);
    return { ran: "none", why: r.why, costUsd: 0, dropped: r.dropped };
  }

  spend.decided();
  const duties = dutyRun(dutiesOf(triggers));
  ctx.duties = duties;
  ctx.reviewCancel ??= async (input) => {
    const m = await call({ model: cfg.screenerModel, max_tokens: 300, system: REVIEW_SYSTEM, messages: [{ role: "user", content: input }] });
    pay(m.model ?? cfg.screenerModel, m.usage, "screen");
    return textOf(m.content);
  };
  const user = [
    ...(duties.duties.length ? [dutyBlock(duties.duties)] : []),
    `Woken because: ${reason}`,
    budget,
    stateText(ctx, states, mids),
    windows,
    ...(reach ? [reach] : []),
    ...(flow ? [flow] : []),
    radar ? radarText(radar, 10) : "radar unavailable",
    `THESIS.md:\n${thesis || "(empty: write one with update_thesis)"}`,
    `Recent journal:\n${d.journalTail(15) || "(empty)"}`,
    "Decide now.",
  ].join("\n\n");
  const run = await runDecider(call, { model: cfg.deciderModel, system: systemPrompt(ctx.accounts), user, tools: makeTools(ctx), maxTurns: cfg.maxTurns, pay, budgetOk: () => spend.mode(cfg.dailyBudgetUsd) !== "exhausted" });
  spend.reviewed();
  spend.setEval(fp());
  spend.markSeen(onceKeys);
  if (run.stop !== "end_turn") ctx.journal(`decider stopped: ${run.stop} after ${run.turns} turns`);
  ctx.duties = null;
  for (const dt of duties.duties) {
    const o = duties.outcome(dt), dec = duties.declined.get(dt.coin);
    if (o === "ignored") ctx.journal(`DUTY IGNORED ${dt.coin} big move (${dt.dir}): neither an entry nor decline_required`);
    else if (dec && !dec.verified && spend.mode(cfg.dailyBudgetUsd) === "ok") {
      try {
        const m = await call({ model: cfg.screenerModel, max_tokens: 300, system: REFUSAL_REVIEW_SYSTEM, messages: [{ role: "user", content: [`Big move: ${dt.reason}`, `Refusal: ${dec.check}: ${dec.detail}`, `Thesis (may be cut):\n${(ctx.thesisDocs?.() ?? [thesis]).join("\n\n").slice(0, 3000)}`, `Recent journal:\n${d.journalTail(10)}`].join("\n\n") }] });
        pay(m.model ?? cfg.screenerModel, m.usage, "screen");
        const v = parseVerdict(textOf(m.content));
        ctx.journal(`DECLINE REVIEW ${dt.coin} ${dec.check}: ${v ? `${v.verdict}${v.objection ? ` (${v.objection})` : ""}` : "unreadable"}`);
      } catch (e) {
        ctx.journal(`DECLINE REVIEW ${dt.coin} failed: ${(e as Error).message.slice(0, 120)}`);
      }
    }
  }
  console.log(`${new Date(now).toISOString()} decider turns=${run.turns} stop=${run.stop} cost=$${spent.toFixed(4)} [${cut(reason, 200)}]`);
  return { ran: "decider", why: reason, costUsd: spent, text: run.text };
}

// ---------- upkeep (code, no LLM) ----------

/** `scope`: "position" for alerts about positions already open and the account's room (sent in dry mode too: the
 * owner placed them), "ticket" for the desk's own tickets (muted in dry mode, like every ticket). */
export interface UpkeepAlert { key: string; title: string; body: string; priority: "default" | "high" | "urgent"; tags: string[]; coin: string; kind: "manual_order" | "limit_breach"; scope: "position" | "ticket" }

/** Phone alerts the code owes the owner between decisions: a stop or target crossed (the ledger only learns of the
 * fill from the owner), worst-case room under a limit inside the buffer, the target reached, an expired ticket. Each
 * key is alerted once (`alerted` is mutated; a level re-arms when price moves back). */
export function upkeepAlerts(i: { accounts: DeskAccount[]; states: AccountState[]; mids: Record<string, number>; now: number; expired: Ticket[]; alerted: { has(k: string): boolean; add(k: string): unknown; delete(k: string): unknown } }): UpkeepAlert[] {
  const out: UpkeepAlert[] = [];
  const once = (a: UpkeepAlert) => { if (!i.alerted.has(a.key)) { i.alerted.add(a.key); out.push(a); } };
  for (const s of i.states) {
    const a = i.accounts.find((x) => x.id === s.accountId);
    if (!a) continue;
    for (const p of s.positions) {
      const m = i.mids[p.coin];
      if (!m) continue;
      const hit = (px: number | null, worse: boolean) => px != null && (p.side === "long" ? (worse ? m <= px : m >= px) : worse ? m >= px : m <= px);
      const stopKey = `stopx:${p.id}:${p.stop}`, tgtKey = `tgtx:${p.id}:${p.target}`;
      if (hit(p.stop, true)) once({ key: stopKey, title: `${a.label} · ${p.coin} ${p.side} crossed its stop`, body: `Mark ${sig(m)}, stop ${sig(p.stop!)}. If it filled: bun run desk close ${p.id} --price <fill>`, priority: "urgent", tags: ["octagonal_sign"], coin: p.coin, kind: "manual_order", scope: "position" });
      else i.alerted.delete(stopKey);
      if (hit(p.target, false)) once({ key: tgtKey, title: `${a.label} · ${p.coin} ${p.side} reached its target`, body: `Mark ${sig(m)}, target ${sig(p.target!)}. If it filled: bun run desk close ${p.id} --price <fill>`, priority: "high", tags: ["dart"], coin: p.coin, kind: "manual_order", scope: "position" });
      else i.alerted.delete(tgtKey);
    }
    const rm = room(a, s, i.mids);
    const day = utcDay(dayStart(i.now, a.rules.resetOffsetMin));
    const buffer = (a.size * a.policy.bufferPct) / 100;
    for (const kind of ["daily", "floor"] as const) {
      const left = kind === "daily" ? rm.dailyUsd : rm.floorUsd;
      if (left < buffer) {
        const t = breachText(a, kind, rm);
        once({ key: `${kind}:${a.id}:${day}`, title: t.title, body: `${t.body}\nWorst case of every open stop and ticket leaves $${Math.round(left)} to the ${kind === "daily" ? "daily limit" : "drawdown floor"}.`, priority: "urgent", tags: t.tags, coin: "", kind: "limit_breach", scope: "position" });
      }
    }
    if (rm.toTargetUsd === 0 && a.stage === "eval") {
      const t = breachText(a, "target", rm);
      once({ key: `target:${a.id}`, title: t.title, body: t.body, priority: "urgent", tags: t.tags, coin: "", kind: "limit_breach", scope: "position" });
    }
  }
  for (const t of i.expired) {
    const a = i.accounts.find((x) => x.id === t.accountId);
    const what = t.intent.kind === "open" ? `${t.intent.side} ${t.intent.coin} ${t.intent.orderType} ${sig(t.intent.entry)}` : t.intent.kind;
    once({ key: `expired:${t.id}`, title: `${a?.label ?? t.accountId} · ticket ${t.id} expired`, body: `${what}. If you placed it and it is still resting, cancel it on the firm's site. If it filled: bun run desk fill ${t.id} --price <fill> (it is archived; re-enter by hand with desk balance if needed).`, priority: "default", tags: ["hourglass"], coin: t.intent.kind === "open" ? t.intent.coin : "", kind: "manual_order", scope: "ticket" });
  }
  return out;
}
