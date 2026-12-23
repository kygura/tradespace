// The timing layer on a setup (docs/timing-spec.md section 2): thesis, then trapped side, then trigger. A setup can
// name the ledger thesis it rests on (`thesisId`) and a timing trigger: ledger check objects (the same kinds and the
// same evaluator as docs/THESIS.md, src/thesis/checks.ts) and optionally `forced: true`, which asks for the trapped
// side opposite the trade breaking (a short wants trapped longs breaking; src/watch/forced.ts).
//
// The watch evaluates it on each tick, in code, against the same tape the thesis pass reads:
//
//   armed      the thesis is open and the trigger is not met yet. The desk shows "waiting for trigger" with how far
//              each condition is; the setup never reaches the decider.
//   triggered  every trigger condition met and no live invalidation of the thesis triggered. From here the existing
//              flow runs: the price trigger, the decider, the guards. It stays triggered (a sweep is a moment, not a
//              state) until the thesis is invalidated or closed, or until it is older than the triggered TTL
//              (radar/config.json timing.triggeredTtl, a timeframe, default 4h): then code reads every condition
//              again from scratch and the setup re-arms unless they all still hold.
//   stale      the thesis was invalidated or closed. Terminal; the setup never reaches the decider.
//
// A setup with neither a thesis nor a timing trigger has no timing state and runs as before. No LLM writes any of this:
// the routine reads it, code sets it.
import type { Kv } from "../journal/store.ts";
import { claimStatus, evaluateCheck, metricOf, oiChangeOver, type Tape } from "../thesis/checks.ts";
import type { LedgerThesis, ThesisCheck } from "../thesis/contract.ts";
import { liveClaims } from "../thesis/ledger.ts";
import { ThesisStore, type SubjectDoc, type ThesisRecord } from "../thesis/store.ts";
import { trappedFor } from "../watch/forced.ts";
import { formatTimeframe } from "../timeframe.ts";
import { changeInbox, LIVE_STATES, readInbox } from "./inbox-store.ts";
import type { ManualSetup } from "./inbox.ts";
import type { Side } from "./types.ts";

export const TIMING_STATES = ["armed", "triggered", "stale"] as const;
export type TimingState = (typeof TIMING_STATES)[number];

/** What the setup waits for besides its price trigger. Empty checks with forced false is no trigger: the thesis gate alone. */
export interface SetupTiming {
  checks: ThesisCheck[];
  forced: boolean;
}

/** One trigger condition as last read: its live value, what it needs and how far it is. */
export interface TimingCheckView {
  check: ThesisCheck;
  status: "supported" | "contradicted" | "unknown";
  value: number | string | null;
  /** In words: what is still missing, e.g. "mark 104.4 needs > 105 (+0.57%, 0.3 ATR)". Null once met or unknown. */
  away: string | null;
}

export interface TimingView {
  state: TimingState;
  /** When this view was computed (the tick's time). */
  at: string;
  /** When the state last changed. */
  since: string;
  reason: string;
  thesis: { id: string; status: LedgerThesis["status"] | "missing"; stance: LedgerThesis["stance"] | null; invalidationTriggered: boolean } | null;
  checks: TimingCheckView[];
  /** The forced condition: the trapped side the trade needs, what the map shows, and its evidence. */
  forced: { need: Side; trappedSide: Side | "none" | null; breaking: boolean; evidence: string[]; met: boolean } | null;
}

/** The setup takes part in the timing layer. */
export const hasTiming = (s: Pick<ManualSetup, "thesisId" | "timing">) => !!(s.thesisId || s.timing);

/** May the setup go on to the decider? True with no timing at all, or once triggered. */
export const timingAllows = (s: Pick<ManualSetup, "thesisId" | "timing" | "timingState">) => !hasTiming(s) || s.timingState?.state === "triggered";

const fmt = (x: number) => (Math.abs(x) >= 1000 ? Math.round(x).toString() : Number(x.toPrecision(5)).toString());
const signed = (x: number, d = 2) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}`;

/** The number a check compares against, and the live number it compares, when both exist. */
function targetOf(c: ThesisCheck, tape: Tape): { value: number | null; target: number | null; label: string; price: boolean; coin: string | null } {
  const num = (r: ReturnType<typeof evaluateCheck>) => (typeof r.evidence?.value === "number" ? r.evidence.value : null);
  switch (c.kind) {
    case "price_vs_level":
      return { value: tape.coins[c.asset]?.snapshot.mark || null, target: c.level, label: "mark", price: true, coin: c.asset };
    case "price_held": {
      const last = tape.coins[c.asset]?.bars1h.at(-1)?.c ?? null;
      return { value: last, target: c.level, label: `1h closes over ${c.window_h}h`, price: true, coin: c.asset };
    }
    case "metric_threshold": {
      const [m, coin] = c.series.split(":") as [Parameters<typeof metricOf>[1], string];
      const snap = tape.coins[coin]?.snapshot;
      return { value: snap ? metricOf(snap, m) : null, target: c.value, label: c.series, price: false, coin };
    }
    case "funding_sign":
      return { value: tape.coins[c.asset]?.snapshot.funding.hl ?? null, target: 0, label: `funding APR % ${c.asset}`, price: false, coin: c.asset };
    case "oi_change": {
      const t = tape.coins[c.asset];
      return { value: t ? oiChangeOver(t, c.window_h) : null, target: c.pct, label: `OI % ${c.window_h}h ${c.asset}`, price: false, coin: c.asset };
    }
    case "vs_btc":
      return { value: num(evaluateCheck(c, tape)), target: c.pct, label: `${c.asset} minus BTC % ${c.window_h}h`, price: false, coin: c.asset };
    case "funding_z":
      return { value: num(evaluateCheck(c, tape)), target: c.z, label: `funding z ${c.asset}`, price: false, coin: c.asset };
    case "liquidations":
      return { value: num(evaluateCheck(c, tape)), target: c.usd, label: `${c.side} liquidations USD ${c.window_h}h ${c.asset}`, price: false, coin: c.asset };
    default:
      return { value: null, target: null, label: c.kind, price: false, coin: null };
  }
}

const opOf = (c: ThesisCheck): string | null => ("op" in c ? c.op : c.kind === "funding_sign" ? (c.sign === "positive" ? ">" : "<") : null);

/** One trigger check against the tape, with the distance left in words (ATR units for a price level). */
export function checkView(c: ThesisCheck, tape: Tape): TimingCheckView {
  const r = evaluateCheck(c, tape);
  const value = r.evidence?.value ?? null;
  if (r.status !== "contradicted") return { check: c, status: r.status, value, away: null };
  const t = targetOf(c, tape);
  const op = opOf(c);
  if (t.value == null || t.target == null || !op) return { check: c, status: r.status, value, away: null };
  let away = `${t.label} ${fmt(t.value)} needs ${op} ${fmt(t.target)}`;
  if (t.price && t.value > 0) {
    const pct = ((t.target - t.value) / t.value) * 100;
    const atr = t.coin ? tape.coins[t.coin]?.snapshot.atrPct?.h1 : null;
    away += ` (${signed(pct)}%${atr && atr > 0 ? `, ${(Math.abs(pct) / atr).toFixed(1)} ATR` : ""})`;
  } else away += ` (${signed(t.target - t.value, 2)})`;
  return { check: c, status: r.status, value, away };
}

/** The thesis a setup rests on, as the timing gate reads it. */
export type ThesisLookup = (id: string) => ThesisRecord | null;

/**
 * The setup's timing state at this tick. Pure. A stale state stays stale; a triggered one stays triggered unless the
 * thesis was invalidated or closed. A setup naming a thesis id the ledger does not have stays armed (never decided).
 */
export function evaluateTiming(s: ManualSetup, tape: Tape, lookup: ThesisLookup, now: number, ttlMin: number | null = null): TimingView {
  const at = new Date(now).toISOString();
  const prev0 = s.timingState ?? null;
  // A trigger older than the TTL is read again from scratch: it starts a new triggered spell only if every condition
  // still holds now, and re-arms otherwise.
  const ageMin = prev0?.state === "triggered" ? (now - Date.parse(prev0.since)) / 60_000 : 0;
  const expired = ttlMin != null && ttlMin > 0 && prev0?.state === "triggered" && Number.isFinite(ageMin) && ageMin >= ttlMin;
  const prev = expired ? null : prev0;
  const note = expired ? `trigger expired after ${formatTimeframe(ttlMin!)}, read again: ` : "";
  const rec = s.thesisId ? lookup(s.thesisId) : null;
  const inv = rec ? liveClaims(rec).filter((c) => c.kind === "invalidation") : [];
  // Read from the stored status and from this tick's tape, so the gate never waits for the thesis pass to run first.
  const invTriggered = inv.some((c) => c.status === "triggered" || claimStatus("invalidation", evaluateCheck(c.check, tape).status) === "triggered");
  const thesis: TimingView["thesis"] = s.thesisId
    ? { id: s.thesisId, status: rec?.thesis.status ?? "missing", stance: rec?.thesis.stance ?? null, invalidationTriggered: invTriggered }
    : null;

  const checks = (s.timing?.checks ?? []).map((c) => checkView(c, tape));
  let forced: TimingView["forced"] = null;
  if (s.timing?.forced) {
    const need = trappedFor(s.side);
    const f = tape.coins[s.coin]?.snapshot.forced ?? null;
    const met = !!f && f.trappedSide === need && f.breaking;
    forced = { need, trappedSide: f?.trappedSide ?? null, breaking: !!f?.breaking, evidence: f?.evidence ?? [], met };
  }
  const view = (state: TimingState, reason: string): TimingView => ({ state, at, since: prev?.state === state ? prev.since : at, reason, thesis, checks, forced });

  if (prev?.state === "stale") return view("stale", prev.reason);
  if (rec && rec.thesis.status !== "open") return view("stale", `thesis ${rec.thesis.id} is ${rec.thesis.status}`);
  if (prev?.state === "triggered") return view("triggered", prev.reason);
  if (s.thesisId && !rec) return view("armed", `${note}waiting for trigger: thesis ${s.thesisId} is not in the ledger`);
  if (invTriggered) return view("armed", `${note}waiting for trigger: an invalidation of thesis ${s.thesisId} is triggered`);

  const missing: string[] = [];
  for (const c of checks) if (c.status !== "supported") missing.push(c.away ?? `${c.check.kind} ${c.status}`);
  if (forced && !forced.met) {
    missing.push(
      forced.trappedSide == null ? `no trapped-side map for ${s.coin}` : forced.trappedSide !== forced.need ? `trapped side is ${forced.trappedSide}, needs ${forced.need}` : `trapped ${forced.need}s not breaking yet`,
    );
  }
  if (missing.length) return view("armed", `${note}waiting for trigger: ${missing.join("; ")}`);
  const parts = [...checks.map((c) => `${c.check.kind} met`), ...(forced ? [`trapped ${forced.need}s breaking`] : []), ...(s.thesisId ? [`thesis ${s.thesisId} open`] : [])];
  return view("triggered", `${note}triggered: ${parts.join(", ") || "no conditions"}`);
}

/** Same state, same values, same reason: nothing worth a write. */
const sameView = (a: TimingView | null | undefined, b: TimingView) =>
  !!a && a.state === b.state && a.reason === b.reason && JSON.stringify(a.checks.map((c) => [c.status, c.value])) === JSON.stringify(b.checks.map((c) => [c.status, c.value])) && a.forced?.met === b.forced?.met && a.forced?.trappedSide === b.forced?.trappedSide;

/** How often an armed setup's live values are rewritten when nothing changed state (the store is on a free tier). */
export const TIMING_REFRESH_MS = 15 * 60_000;

/** Live setups, and a conjecture whose order rests or whose trade is open: its confirmation and thesis still matter. */
const watched = (s: ManualSetup) => LIVE_STATES.includes(s.state) || (!!s.conjecture?.live && s.conjecture.live.phase !== "done");

export type TimingPassResult = { line: string; armed: number; changed: number };

/**
 * The watch tick's timing pass: every live setup with timing, evaluated on this tick's tape and the ledger. One inbox
 * read, one read of the thesis index and of each subject it needs, and a compare-and-set write only when a state
 * changed or an armed setup's values are older than TIMING_REFRESH_MS. `armed`: setups still waiting (the watch keeps
 * running the pass every tick while any is).
 */
export async function timingPass(kv: Kv, tape: Tape, now: number, refreshMs = TIMING_REFRESH_MS, ttlMin: number | null = null): Promise<TimingPassResult> {
  const doc = await readInbox(kv);
  const live = doc.items.filter((s) => watched(s) && hasTiming(s));
  if (!live.length) return { line: "no setups with timing", armed: 0, changed: 0 };
  const ids = [...new Set(live.map((s) => s.thesisId).filter((x): x is string => !!x))];
  const recs = new Map<string, ThesisRecord>();
  if (ids.length) {
    const store = new ThesisStore(kv);
    const index = await store.index();
    const subjects = index.filter((i) => i.ids.some((id) => ids.includes(id)));
    const docs = await Promise.all(subjects.map((i) => store.read(i.subject)));
    for (const d of docs.filter((x): x is SubjectDoc => !!x)) for (const t of d.theses) if (ids.includes(t.thesis.id)) recs.set(t.thesis.id, t);
  }
  const lookup: ThesisLookup = (id) => recs.get(id) ?? null;
  const next = new Map<string, TimingView>();
  const flips: string[] = [];
  for (const s of live) {
    const v = evaluateTiming(s, tape, lookup, now, ttlMin);
    const prev = s.timingState;
    // A re-trigger after the TTL is a new spell (new `since`): written and logged like a flip.
    const flipped = prev?.state !== v.state || (!!prev && prev.since !== v.since);
    if (flipped) flips.push(`${s.id} ${prev?.state ?? "new"}→${v.state}`);
    if (flipped || (!sameView(prev, v) && (!prev || now - Date.parse(prev.at) >= refreshMs))) next.set(s.id, v);
  }
  const armed = live.filter((s) => (next.get(s.id) ?? s.timingState)?.state === "armed").length;
  if (next.size) {
    await changeInbox(kv, now, (d) => {
      let hit = false;
      const items = d.items.map((x) => {
        const v = next.get(x.id);
        if (!v || !watched(x)) return x;
        hit = true;
        const ev = x.timingState?.state !== v.state ? [...x.events, { at: v.at, by: "watch", what: `timing ${x.timingState?.state ?? "new"} → ${v.state}: ${v.reason}`.slice(0, 300) }].slice(-60) : x.events;
        return { ...x, timingState: v, events: ev };
      });
      return { doc: hit ? { ...d, items } : null, out: null };
    });
  }
  return { line: `${live.length} with timing, ${armed} armed${flips.length ? `, ${flips.join(", ")}` : ""}${next.size ? `, ${next.size} written` : ""}`, armed, changed: flips.length };
}

/** The setup's timing for a client: its state, why, and each condition with its live value and distance. */
export function timingBrief(s: ManualSetup) {
  if (!hasTiming(s)) return null;
  const v = s.timingState;
  return {
    state: v?.state ?? "armed",
    reason: v?.reason ?? "waiting for trigger: not evaluated yet (the watch reads it on its next tick)",
    at: v?.at ?? null,
    thesis: v?.thesis ?? (s.thesisId ? { id: s.thesisId, status: null, stance: null } : null),
    checks: (v?.checks ?? (s.timing?.checks ?? []).map((check) => ({ check, status: "unknown" as const, value: null, away: null }))).map((c) => ({ kind: c.check.kind, status: c.status, value: c.value, away: c.away })),
    forced: v?.forced ?? (s.timing?.forced ? { need: trappedFor(s.side), trappedSide: null, breaking: false, evidence: [], met: false } : null),
  };
}

