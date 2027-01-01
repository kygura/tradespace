// The board's store (rules: src/desk/plan.ts): files a chart reader's ideas as plans in the inbox, builds the packet the
// checker works from, and keeps its answer. Nothing here arms, sizes or sends anything.
//
//   filePlans     after PUT /api/v1/timeframes/<chart>: the same plan changes nothing; a changed one is a new plan that
//                 takes the old one's place; one the chart's new read no longer has is withdrawn. A plan the owner armed or
//                 held is left alone.
//   checkPacket   GET /api/v1/inbox/checks: every plan without an answer, each with the price now, its chart's closed bars
//                 and the past times its trigger fired, all read by code
//   writeCheck    POST /api/v1/inbox/<id>/check: one answer, for the levels it names and on data under FRESH_MIN old
import { z } from "zod";
import { chartBars } from "../charts/read.ts";
import type { StoredRead } from "../charts/store.ts";
import type { ChartSettings } from "../charts/settings.ts";
import { InputError } from "../core/risk.ts";
import { pool } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { chartOptions, type OptionsBoard } from "../options/read.ts";
import { atr, round } from "../stats.ts";
import { TF_HOURS, type Timeframe } from "../timeframe.ts";
import type { Bar } from "../types.ts";
import { readForcedMap } from "../watch/forced-store.ts";
import { gradeSetup, HORIZON_BARS_DEFAULT, subjectOfInbox } from "./grade.ts";
import { blankSetup, changeInbox, LIVE_STATES, planOver, readInbox, SetupError, withEvent, type ManualSetup } from "./inbox.ts";
import { beyond, CALLS, cameFirst, closesOf, FRESH_MIN, levelsOf, planKey, samePlan } from "./plan.ts";

const H = 3_600_000;
const iso = (t: number) => new Date(t).toISOString();
/** A plan stands at most as long as any setup may (SubmitSchema expires_in_hours), and never under the inbox's default. */
const LIFE_H = { min: 72, max: 720 };

export interface Filed { id: string; coin: string; side: string; is: "new" | "changed" | "same" | "dropped_by_owner" }

type ReadIdea = StoredRead["ideas"][number];

function planOf(i: ReadIdea, tf: Timeframe, exit: "target" | "owner", o: { now: number; by: string; key: string; taken: ReadonlySet<string> }): ManualSetup {
  const at = iso(o.now);
  const lifeH = Math.min(LIFE_H.max, Math.max(LIFE_H.min, HORIZON_BARS_DEFAULT * TF_HOURS[tf]));
  return {
    ...blankSetup(o),
    coin: i.coin.toUpperCase(), side: i.side, orderType: "limit", entries: [i.entry], stop: i.stop, targets: i.target != null ? [i.target] : [], timeframe: tf,
    expiresAt: iso(o.now + lifeH * H), rationale: i.why, invalidation: i.kills, tags: [i.setup.toLowerCase()], submitKey: o.key,
    ...(i.narratives?.length ? { narratives: i.narratives } : {}),
    // Sized when it is armed: nobody trades a plan that is only on the board.
    needsPreview: false,
    plan: { from: "reader", exit, condition: i.condition, waits: i.trigger ? { op: i.trigger.close, level: i.trigger.level, tf, closedAt: i.state === "ready" ? at : null } : null },
    checkDue: { at, why: "new" },
  };
}

/** A chart's stored read onto the board. */
export async function filePlans(kv: Kv, read: Pick<StoredRead, "tf" | "ideas">, set: Pick<ChartSettings, "exit">, o: { now: number; by: string; key: string }): Promise<Filed[]> {
  const at = iso(o.now), tf = read.tf;
  return changeInbox(kv, o.now, (doc) => {
    const taken = new Set(doc.items.map((x) => x.id));
    const ideas = read.ideas.map((i) => {
      const s = planOf(i, tf, set.exit, { ...o, taken });
      taken.add(s.id);
      return s;
    });
    const live = doc.items.filter((x) => x.plan && !x.conjecture && LIVE_STATES.includes(x.state));
    // One he dropped himself stays dropped for as long as it would have stood, however often the chart shows it again.
    const refused = doc.items.filter((x) => x.plan?.over?.why === "dropped by the owner" && x.expiresAt && Date.parse(x.expiresAt) > o.now);
    const claimed = new Set<string>();
    const same = ideas.map((s) => {
      const x = live.find((y) => !claimed.has(y.id) && samePlan(y, s));
      if (x) claimed.add(x.id);
      return x ?? null;
    });
    // What this chart's reader may take back: its own plans nobody else has touched.
    const own = live.filter((x) => x.plan!.from === "reader" && x.timeframe === tf && x.state === "logged");
    const out: Filed[] = [], fresh: ManualSetup[] = [], gone = new Map<string, string | null>();
    ideas.forEach((s, k) => {
      const say = (id: string, is: Filed["is"]) => void out.push({ id, coin: s.coin, side: s.side, is });
      if (same[k]) return say(same[k]!.id, "same");
      const no = refused.find((x) => samePlan(x, s));
      if (no) return say(no.id, "dropped_by_owner");
      const was = own.find((x) => !claimed.has(x.id) && x.coin === s.coin && x.side === s.side);
      if (was) (claimed.add(was.id), gone.set(was.id, s.id));
      fresh.push(withEvent({ ...s, replaces: was ? [was.id] : [], checkDue: { at, why: was ? "changed" : "new" } }, at, o.by, was ? `the ${tf} read changed it: takes the place of ${was.id}` : `from the ${tf} read`));
      say(s.id, was ? "changed" : "new");
    });
    for (const x of own) if (!claimed.has(x.id)) gone.set(x.id, null);
    // The same plan, now said to come from other narratives: only that changes. A read that names none leaves it.
    const named = new Map(read.ideas.flatMap((i, k) => (same[k] && i.narratives && JSON.stringify(i.narratives) !== JSON.stringify(same[k]!.narratives ?? []) ? [[same[k]!.id, i.narratives] as const] : [])));
    if (!fresh.length && !gone.size && !named.size) return { doc: null, out };
    const items = doc.items.map((x) => {
      if (!gone.has(x.id)) return named.has(x.id) ? { ...x, narratives: named.get(x.id) } : x;
      const by = gone.get(x.id), why = by ? `replaced by ${by}` : `the ${tf} chart's new read no longer has it`;
      return withEvent({ ...x, state: "cancelled" as const, ...(by ? { replacedBy: by } : {}), ...planOver(x, at, why) }, at, o.by, why);
    });
    return { doc: { ...doc, items: [...fresh, ...items] }, out };
  });
}

// ----------------------------------------------------------------------------------------------- the checker's packet

export interface PastFires {
  /** How far back the bars go. */
  since: string;
  what: string;
  /** Times it fired and ended, one trade at a time: a fire while the last one ran is not counted again. */
  times: number;
  made_money: number;
  lost: number;
  not_filled: number;
  still_open: number;
  avg_r: number | null;
  latest: Array<{ at: string; result: string; r: number | null }>;
}

/** Earlier times this plan's trigger fired at these prices, and how the plan would have ended: graded like any other
 * (src/desk/grade.ts), after fees. For a plan that waits for a close, each close beyond the level from the other side; for
 * one that waits for price, each time price came to the entry from the far side. Pure. */
export function pastFires(s: ManualSetup, bars: readonly Bar[], now: number): PastFires | null {
  const subject = subjectOfInbox(s), w = s.plan?.waits ?? null, from = bars[0]?.t;
  if (from == null || subject.entry == null) return null;
  const long = s.side === "long", entry = subject.entry;
  const at: number[] = [];
  if (w) {
    const cs = closesOf(w.tf, bars, now);
    for (let i = 1; i < cs.length; i++) if (beyond(w, cs[i]!.c) && !beyond(w, cs[i - 1]!.c)) at.push(cs[i]!.at);
  } else for (let i = 1; i < bars.length; i++) {
    const b = bars[i]!, was = bars[i - 1]!.c;
    if (b.t + H <= now && (long ? was > entry && b.l <= entry : was < entry && b.h >= entry)) at.push(b.t);
  }
  const lifeMs = s.expiresAt ? Date.parse(s.expiresAt) - Date.parse(s.createdAt) : LIFE_H.min * H;
  // One written after its close came: that close is this plan, not its past.
  if (cameFirst(s)) {
    while (at.length && at.at(-1)! > Date.parse(s.createdAt)) at.pop();
    at.pop();
  }
  const latest: PastFires["latest"] = [], rs: number[] = [];
  let busy = 0, notFilled = 0, open = 0, made = 0;
  for (const t of at) {
    // The fire the plan itself waits on is not its past.
    if (t < busy || t >= Date.parse(s.createdAt)) continue;
    const g = gradeSetup({ ...subject, after: null, atMs: t, expiresAtMs: t + lifeMs }, bars, now);
    const r = g.netR == null ? null : round(g.netR, 2);
    if (r != null) (rs.push(r), r > 0 && made++);
    else if (g.ungraded === "not_filled") notFilled++;
    else open++;
    busy = g.exit ? Date.parse(g.exit.at) : t + lifeMs;
    latest.push({ at: iso(t), result: g.exit ? (g.exit.kind === "horizon" ? "out at the end of its time" : `hit its ${g.exit.kind}`) : g.ungraded === "not_filled" ? "never came back to the entry" : "not over", r });
  }
  return {
    since: iso(from), what: w ? `a ${w.tf} close ${w.op} ${w.level}` : `price came to ${entry} from ${long ? "above" : "below"}`,
    times: rs.length, made_money: made, lost: rs.length - made, not_filled: notFilled, still_open: open, avg_r: rs.length ? round(rs.reduce((a, b) => a + b, 0) / rs.length, 2) : null, latest: latest.slice(-6),
  };
}

export interface PacketDeps { kv: Kv; now: number; candles: (coin: string, interval: "1h" | "1d" | "15m", hours: number) => Promise<Bar[]>; /** The options board, when it can be read. */ options?: () => Promise<OptionsBoard> }
/** Closed bars of its chart a plan comes with; the checker fetches more when it needs them. */
const BARS = 30;
const HISTORY_H = { fast: 90 * 24, slow: 200 * 24 };

/** Every plan the checker has not answered, with what code can read for it. A reading older than FRESH_MIN is not given:
 * it is named under `unknown`. */
export async function checkPacket(d: PacketDeps) {
  const { now } = d;
  const doc = await readInbox(d.kv);
  const due = doc.items.filter((s) => LIVE_STATES.includes(s.state) && s.checkDue);
  const byId = new Map(doc.items.map((s) => [s.id, s]));
  const forced = due.length ? await readForcedMap(d.kv).catch(() => null) : null;
  const board = due.length && d.options ? await d.options().catch(() => null) : null;
  const slow = (s: ManualSetup) => s.timeframe === "1d" || s.timeframe === "1w";
  const hours = new Map<string, Bar[]>(), days = new Map<string, Bar[]>(), fast = new Map<string, Bar[]>();
  await pool([...new Set(due.map((s) => s.coin))], 3, async (coin) => {
    const mine = due.filter((s) => s.coin === coin);
    const get = async (to: Map<string, Bar[]>, tf: "1h" | "1d" | "15m", h: number) => void (await d.candles(coin, tf, h).then((b) => to.set(coin, b), () => {}));
    await get(hours, "1h", mine.some(slow) ? HISTORY_H.slow : HISTORY_H.fast);
    if (mine.some(slow)) await get(days, "1d", (BARS + 20) * TF_HOURS["1w"]);
    if (mine.some((s) => s.timeframe === "15m")) await get(fast, "15m", 24);
  });
  const charts: Record<string, Array<[time: string, open: number, high: number, low: number, close: number]>> = {};
  const plans = due.map((s) => {
    const tf = s.timeframe ?? "1h", h1 = hours.get(s.coin) ?? [], unknown: string[] = [];
    const last = h1.at(-1), px = last && now - last.t < H + FRESH_MIN * 60_000 ? last.c : null;
    if (px == null) unknown.push("the price now");
    const bars = tf === "1h" ? h1.filter((b) => b.t + H <= now) : chartBars(tf, { bars1h: h1, days: days.get(s.coin), fast: fast.get(s.coin) }, now);
    if (bars.length) charts[`${s.coin} ${tf}`] ??= bars.slice(-BARS).map((b) => [iso(b.t).slice(0, 16), b.o, b.h, b.l, b.c]);
    else unknown.push(`the ${tf} bars`);
    const a = atr(bars, 14), entry = subjectOfInbox(s).entry ?? px;
    const f = forced?.coins[s.coin] ?? null, age = forced ? (now - Date.parse(forced.at)) / 60_000 : null;
    const crowd = f && age != null && age <= FRESH_MIN ? { at: forced!.at, trapped: f.trappedSide, breaking: f.breaking, crowding: f.crowding, evidence: f.evidence.slice(0, 6), pressure: f.pressure.slice(0, 6) } : null;
    if (!crowd) unknown.push(f && age != null ? `the crowd: its map is ${Math.round(age)} minutes old` : "the crowd: no map for this coin");
    const o = board ? chartOptions(board, tf, [s.coin]) : null, options = o?.coins[s.coin] ?? null;
    if (!options) unknown.push(!o || o.gaps.length ? "options and dealer gamma: the board could not be read" : "options and dealer gamma: none listed for this coin and chart");
    const old = (s.replaces ?? []).map((id) => byId.get(id)).find((x) => x?.check);
    return {
      id: s.id, key: planKey(s), due: { at: s.checkDue!.at, why: s.checkDue!.why }, from: s.plan?.from ?? null, coin: s.coin, side: s.side, chart: tf, setup: s.tags.join(", "),
      entries: s.entries, stop: s.stop, targets: s.targets, exit: s.plan?.exit ?? "target", waits_for: s.plan?.waits ? { close: s.plan.waits.op, level: s.plan.waits.level, closed_at: cameFirst(s) ? "before it was written" : s.plan.waits.closedAt } : null, timing: s.timing ?? null,
      condition: s.plan?.condition ?? null, why: s.rationale, kills: s.invalidation, written_at: s.createdAt, expires_at: s.expiresAt,
      price: px == null ? null : { px, at: iso(now) },
      stop_pct: entry ? round((Math.abs(entry - s.stop) / entry) * 100, 2) : null, stop_atr: entry && a ? round(Math.abs(entry - s.stop) / a, 2) : null, reward_to_risk: entry && s.targets[0] != null ? round(Math.abs(s.targets[0] - entry) / Math.abs(entry - s.stop), 2) : null,
      past: h1.length ? pastFires(s, h1, now) : null, crowd, options: options && { at: o!.at, oi_at: o!.oi_at, assumes: o!.assumes, ...options }, unknown,
      before: old ? { id: old.id, call: old.check!.call, objection: old.check!.objection, entries: old.entries, stop: old.stop, targets: old.targets } : null,
    };
  });
  return { at: iso(now), fresh_min: FRESH_MIN, plans, charts };
}

// --------------------------------------------------------------------------------------------------------- its answer

const line = (min: number, max: number) => z.string().trim().min(min).max(max);
export const CheckSchema = z.strictObject({
  id: z.string(),
  key: line(1, 40).describe("The plan's `key` from the packet: the answer counts for those levels only."),
  call: z.enum(CALLS),
  objection: line(10, 300).describe("The strongest thing against the plan, on a keep too."),
  why: line(10, 600).describe("Why it is kept or dropped all the same."),
  past: line(5, 300).describe("What the past times its trigger fired show."),
  found: z.array(line(1, 300)).max(8).default([]).describe("What the live data says, each with its number and time."),
  unknown: z.array(line(1, 200)).max(8).default([]).describe("What could not be read, or only from data over 30 minutes old."),
  sources: z.array(z.string().url().startsWith("https://").max(500)).max(12).default([]),
  data_at: z.string().datetime({ offset: true }).describe("The time of the oldest live reading it rests on."),
});

/** One answer on one plan. It is refused for a plan that has changed since, one already answered, and on old data. */
export function writeCheck(s: ManualSetup, raw: unknown, o: { now: number; by: string }): ManualSetup {
  const x = CheckSchema.parse(raw);
  if (!LIVE_STATES.includes(s.state)) throw new SetupError(`${s.id} is ${s.state}: there is nothing left to check`);
  if (!s.checkDue) throw new SetupError(s.check ? `${s.id} already has the checker's answer (${s.check.call})` : `${s.id} is not a plan the checker reads`);
  if (x.key !== planKey(s)) throw new SetupError(`${s.id} changed since that packet: read it again`);
  const dataAt = Date.parse(x.data_at), age = (o.now - dataAt) / 60_000;
  if (age > FRESH_MIN) throw new InputError(`data_at: ${Math.round(age)} minutes old. Older than ${FRESH_MIN} is unknown: read it again, or leave it out and name it in unknown`);
  if (age < -2) throw new InputError("data_at is in the future");
  const at = iso(o.now);
  return withEvent({
    ...s, checkDue: null,
    check: { at, by: o.by, call: x.call, objection: x.objection, why: x.why, past: x.past, found: x.found, unknown: x.unknown, sources: x.sources, dataAt: iso(dataAt), on: levelsOf(s), owner: null },
  }, at, o.by, `the checker says ${x.call}: ${x.objection}`);
}
