// The watch tick's part on the desk's store (src/watch-cli.ts runs it after measuring): the stop-out locks, the signal
// queue and its wake, and the thesis pass, each spending as few store commands as it can (the store and the routine
// are on free tiers). A quiet tick (nothing fired, no open thesis) is one command: the versions of the queue and of the
// thesis index together (Kv.versions). The goals' tape pass runs every 15 minutes (src/goals/recheck.ts). The cooldown is read only when something fired; the thesis pass runs every tick
// while a thesis is open (its claims are checked against each tick's tape), and otherwise only when the ledger's index
// moved, or once an hour.
import { cooldownView, readCooldown } from "../journal/cooldown.ts";
import type { Kv } from "../journal/store.ts";
import type { Fetch } from "../http.ts";
import { thesisPass, type RecheckOpenResult, type ThesisPassDeps } from "../thesis/recheck.ts";
import { INDEX_KEY } from "../thesis/store.ts";
import { INBOX_KEY } from "../desk/inbox-store.ts";
import type { TimingPassResult } from "../desk/timing.ts";
import { GOALS_TAPE_EVERY_MS } from "../goals/recheck.ts";
import type { BreadthState } from "./breadth.ts";
import { WatchQueue, toQueued, type QueuedSignal, type SignalPayload } from "./queue.ts";
import { applyCooldown } from "./run.ts";
import type { RadarEvent, Severity } from "./types.ts";
import { formatTimeframe, tfEnv } from "../timeframe.ts";
import { atOrAbove, queueWake, routineRefusedForGood, routineWent, wake, wakeText, withDeskPicture, type WakeCall, type WakeConfig } from "./wake.ts";
import { fallbackOf, planRefused, startFallback } from "./fallback.ts";

type Env = Record<string, string | undefined>;

/** `open`: theses open (checked or left for the next tick), null when the pass did not finish. `settled`: nothing open
 * and nothing pending (no alert held or failed), so later ticks may skip the pass while the index stays put. */
export type ThesisResult = { line: string; open: number | null; settled: boolean };

/** The watch's thesis pass (src/thesis/recheck.ts) with what the desk's gate needs. */
export async function runThesisPass(d: Omit<ThesisPassDeps, "onChecked">): Promise<ThesisResult> {
  let res: { n: number; r: RecheckOpenResult } | null = null;
  const line = await thesisPass({ ...d, onChecked: (n, r) => (res = { n, r }) });
  const done = res as { n: number; r: RecheckOpenResult } | null;
  return { line, open: done?.n ?? null, settled: !!done && done.n === 0 && !done.r.alerts && !done.r.errors.length };
}

/** With nothing open, the pass still runs this often (an old-style thesis in the journal waiting to be migrated). */
export const THESIS_IDLE_RECHECK_MS = 60 * 60_000;

export type DeskTickInput = {
  now: number;
  generatedAt: string;
  /** This tick's fired signals (at or above the queued severity), the cooldown already applied. */
  payloads: SignalPayload[];
  cfg: WakeConfig;
  regime: unknown;
  profiles: unknown;
  /** The watch's dedupe marks after this tick, stored with the queue for the next fresh process. */
  fired: Record<string, number>;
  /** The breadth sweep's state, stored the same way (only when the tick writes the queue anyway). */
  breadth?: BreadthState;
  /** The thesis pass for this tick's tape; the desk decides whether it runs. */
  theses?: () => Promise<ThesisResult>;
  /** The goals' tape pass (src/goals/recheck.ts), run at most every GOALS_TAPE_EVERY_MS; returns its log line. */
  goals?: () => Promise<string>;
  /** Desk items the watch itself queues with the signals: its volatility-window items (src/watch/windows.ts). */
  items?: QueuedSignal[];
  /** The setups' timing pass (src/desk/timing.ts) on this tick's tape; the desk decides whether it runs. */
  timing?: () => Promise<TimingPassResult>;
};

/** RADAR_WAKE_PARK: how long wakes stay parked after the routine refuses for good (paused, token or routine gone), a
 * timeframe (default 1h). Each refusal in a row doubles it, up to RADAR_WAKE_PARK_MAX (default 4h). One try per
 * window: a parked tick decides no wake, so a quiet tick writes nothing to the queue. */
export const WAKE_PARK_DEFAULT_MIN = 60;
export const WAKE_PARK_MAX_DEFAULT_MIN = 240;

export type DeskTick = { queued: number; call: WakeCall | null; woke: string; wakes: number; theses: string; goals: string; timing: string };

export class WatchDesk {
  readonly queue: WatchQueue;
  /** The last thesis pass: open count (for the idle wake), whether it found nothing to watch, the index version then. */
  #thesis = { open: 0, settled: false, index: -1, at: -Infinity };
  /** When the goals' tape pass last ran. */
  #goalsAt = -Infinity;
  /** The last timing pass: setups still armed, the inbox and ledger versions then, when it ran. */
  #timing = { armed: 0, inbox: -1, index: -1, at: -Infinity, ok: false };
  /** Wakes parked after a refusal for good: until when, why, and how many refusals in a row. */
  #park = { until: -Infinity, why: "", strikes: 0 };

  constructor(
    readonly kv: Kv,
    readonly deps: { env: Env; fetch: Fetch; log: (msg: string) => void },
  ) {
    this.queue = new WatchQueue(kv, deps.log);
  }

  /** The stop-out locks on the events, read only when one of them is queued (at or above `min`). `note` is null when
   * nothing was read. */
  async cooldown(events: RadarEvent[], min: Severity, now: number): Promise<{ events: RadarEvent[]; note: string | null }> {
    if (!atOrAbove(events, min).length) return { events, note: null };
    try {
      return { events: applyCooldown(events, cooldownView(await readCooldown(this.kv, now), now), now), note: "ok" };
    } catch (err) {
      return { events, note: `failed: ${err instanceof Error ? err.message : err}` };
    }
  }

  /** Queue the tick's signals, decide and send the wake (recorded on the queue before the call goes; taken back only
   * when the routine definitely refused it), then the thesis pass when it is due. */
  async tick(t: DeskTickInput): Promise<DeskTick> {
    const s = await this.queue.sync(
      [...t.payloads.map(toQueued), ...(t.items ?? [])],
      { regime: t.regime, profiles: t.profiles, at: t.generatedAt, fired: t.fired, ...(t.breadth ? { breadth: t.breadth } : {}) },
      { now: t.now, also: [INDEX_KEY, INBOX_KEY], decide: (q) => this.#parked(queueWake(q.items, t.now, q.lastWakeAt ? Date.parse(q.lastWakeAt) : undefined, t.cfg, this.#thesis.open > 0), t.now) },
    );
    const call = s.call;
    let woke = call?.reason ?? "no decision";
    let wakes = 0;
    if (call?.wake && s.wake) {
      const full = { ...call, batch: await withDeskPicture(this.kv, call.batch) };
      const r = await wake(full, t.generatedAt, this.deps.env, this.deps.fetch, t.cfg.attentionCap);
      // The plan refused it: the same run on the API key, when the owner set that up (fallback.ts).
      if (planRefused(r.routine) && fallbackOf(this.deps.env)) r.routine = `${await startFallback(this.kv, this.deps.env, wakeText(full, t.generatedAt, t.cfg.attentionCap), t.now)}; plan: ${r.routine}`;
      woke = `${call.reason}: ${call.batch.length} signal(s)${call.quiet ? ", quiet" : ""}, routine ${r.routine}`;
      if (routineWent(r.routine)) {
        wakes = 1;
        this.#park = { until: -Infinity, why: "", strikes: 0 };
      } else {
        await this.queue.rollback(s.wake);
        const why = routineRefusedForGood(r.routine);
        if (why) woke += `; ${this.#parkFor(why, t.now)}`;
      }
    }
    if (s.error) woke += `; queue not written (${s.error}), kept for the next tick`;

    let theses = "off";
    if (t.theses) {
      const g = this.#thesis;
      const index = s.versions[INDEX_KEY];
      const due = !g.settled || index == null || index !== g.index || t.now - g.at >= THESIS_IDLE_RECHECK_MS;
      if (!due) theses = "none open (ledger unchanged)";
      else
        try {
          const r = await t.theses();
          theses = r.line;
          if (r.open != null) g.open = r.open;
          Object.assign(g, { settled: r.settled, index: index ?? -1, at: t.now });
        } catch (err) {
          theses = `failed: ${err instanceof Error ? err.message : err}`;
          g.settled = false;
        }
    }
    let goals = "off";
    if (t.goals) {
      if (t.now - this.#goalsAt < GOALS_TAPE_EVERY_MS) goals = "not due";
      else {
        this.#goalsAt = t.now;
        goals = await t.goals().catch((err: unknown) => `failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    // After the thesis pass, so a thesis it just invalidated reads stale here. Every tick while a setup is armed (its
    // trigger is read on each tick's tape); otherwise only when the inbox or the ledger moved, or hourly.
    let timing = "off";
    if (t.timing) {
      const g = this.#timing;
      const inbox = s.versions[INBOX_KEY];
      const index = s.versions[INDEX_KEY];
      const due = !g.ok || g.armed > 0 || inbox == null || inbox !== g.inbox || index !== g.index || t.now - g.at >= THESIS_IDLE_RECHECK_MS;
      if (!due) timing = "none armed (inbox unchanged)";
      else
        try {
          const r = await t.timing();
          timing = r.line;
          // Our own write moves the inbox version; read it as moved once more next tick, which is cheap and harmless.
          Object.assign(g, { armed: r.armed, inbox: inbox ?? -1, index: index ?? -1, at: t.now, ok: true });
        } catch (err) {
          timing = `failed: ${err instanceof Error ? err.message : err}`;
          g.ok = false;
        }
    }
    return { queued: t.payloads.length + (t.items?.length ?? 0), call, woke, wakes, theses, goals, timing };
  }

  /** While parked, a wake the policy wants is held back (its signals stay unreviewed on the queue for the next try). */
  #parked(call: WakeCall, now: number): WakeCall {
    if (!call.wake || now >= this.#park.until) return call;
    return { ...call, wake: false, reason: `${call.reason}, held: routine ${this.#park.why}, next try ${new Date(this.#park.until).toISOString().slice(11, 16)} UTC` };
  }

  /** Parks wakes after a refusal for good; returns the log note. */
  #parkFor(why: string, now: number): string {
    const env = this.deps.env;
    const warn = this.deps.log;
    const max = tfEnv(env, ["RADAR_WAKE_PARK_MAX"], WAKE_PARK_MAX_DEFAULT_MIN, 5, 24 * 60, warn);
    const base = Math.min(tfEnv(env, ["RADAR_WAKE_PARK"], WAKE_PARK_DEFAULT_MIN, 5, 24 * 60, warn), max);
    const strikes = this.#park.strikes + 1;
    const min = Math.min(base * 2 ** (strikes - 1), max);
    this.#park = { until: now + min * 60_000, why, strikes };
    return `wakes parked for ${formatTimeframe(min)}`;
  }
}
