// The weekly gate log: the five-year plan's own record of the macro gate (src/macro.ts, macroGate). The scheduled job
// (GET /api/cron/gate, vercel.json "schedules") reads the gate once a week (GATE_EVERY_WEEKS=2 for every two weeks),
// stores the read, and compares it with the last stored one. When a condition or a confirmation flips, the open count
// crosses the ramp or deploy line, or the phase changes, one `gate_change` desk event goes on the signal queue
// (src/watch/queue.ts), the same channel the owner hears every other desk event on. No change, no message.
//
//   fiveyear:gate   { reads: newest first, at most LOG_MAX; lastRunAt; lastStatus }
//
// A condition going to or from "n/a" is a source that failed or came back, not a flip: it is noted on the read and
// never alerts. A run where most sources failed (fewer than MIN_OF conditions with inputs) stores nothing.
import type { Kv } from "../journal/store.ts";
import { GATE_PHASES, MACRO, getMacro, type GateCondition, type GatePhase, type GateState, type MacroGate } from "../macro.ts";
import { appendItems, deskItem } from "../watch/queue.ts";

export const GATE_LOG_KEY = "fiveyear:gate";
/** About five years of weekly reads. */
export const LOG_MAX = 270;
/** Fewer conditions with inputs than this and the read is not stored (the sources were down). */
export const MIN_OF = 4;
const DAY = 86_400_000;

export interface LoggedCondition {
  key: string;
  name: string;
  state: GateState;
  tests: string[];
}
export interface LoggedRead {
  at: string;
  date: string;
  open: number;
  of: number;
  partly: number;
  confirmed: boolean;
  phase: GatePhase;
  conditions: LoggedCondition[];
  confirmations: LoggedCondition[];
}
export interface GateLog {
  reads: LoggedRead[];
  lastRunAt: string | null;
  lastStatus: string | null;
}
export interface GateChange {
  kind: "condition" | "confirmation" | "phase" | "crossing";
  key: string;
  name: string;
  from: string;
  to: string;
}

export const emptyLog = (): GateLog => ({ reads: [], lastRunAt: null, lastStatus: null });
const isLog = (v: unknown): v is GateLog => !!v && typeof v === "object" && Array.isArray((v as GateLog).reads);

export async function readGateLog(kv: Kv): Promise<GateLog> {
  const v = await kv.get(GATE_LOG_KEY).catch(() => null);
  return isLog(v) ? { ...emptyLog(), ...v } : emptyLog();
}

const logged = (x: GateCondition): LoggedCondition => ({
  key: x.key,
  name: x.name,
  state: x.state,
  tests: x.tests.map((t) => `${t.ok === null ? "?" : t.ok ? "ok" : "no"} ${t.text}`),
});

export function toLogged(g: MacroGate, at: string): LoggedRead {
  return {
    at,
    date: g.date,
    open: g.open,
    of: g.of,
    partly: g.partly,
    confirmed: g.confirmations.every((c) => c.state === "open"),
    phase: g.phase,
    conditions: g.conditions.map(logged),
    confirmations: g.confirmations.map(logged),
  };
}

/** What changed from `prev` to `next`. Pure. */
export function diffReads(prev: LoggedRead, next: LoggedRead): GateChange[] {
  const out: GateChange[] = [];
  const flips = (kind: "condition" | "confirmation", a: LoggedCondition[], b: LoggedCondition[]) => {
    const was = new Map(a.map((x) => [x.key, x.state]));
    for (const x of b) {
      const from = was.get(x.key);
      if (!from || from === x.state || from === "n/a" || x.state === "n/a") continue;
      out.push({ kind, key: x.key, name: x.name, from, to: x.state });
    }
  };
  flips("condition", prev.conditions, next.conditions);
  flips("confirmation", prev.confirmations, next.confirmations);
  const G = MACRO.gate;
  for (const [line, name] of [[G.rampAt, "ramp line"], [G.deployAt, "deploy line"]] as const) {
    const up = prev.open < line && next.open >= line;
    const down = prev.open >= line && next.open < line;
    if (up || down) out.push({ kind: "crossing", key: name.replace(" ", "_"), name: `${line}/7 ${name}`, from: `${prev.open}/7`, to: `${next.open}/7` });
  }
  if (prev.phase !== next.phase) out.push({ kind: "phase", key: "phase", name: "phase", from: String(prev.phase), to: String(next.phase) });
  return out;
}

/** One line per change, for the desk event and the page. */
export function changeText(c: GateChange): string {
  if (c.kind === "phase") return `phase ${c.from} to ${c.to} (${GATE_PHASES[Number(c.to) as GatePhase]})`;
  if (c.kind === "crossing") return `open count ${c.from} to ${c.to}, across the ${c.name}`;
  return `${c.name} ${c.from} to ${c.to}`;
}

export const readSummary = (r: LoggedRead) =>
  `${r.open}/7 open${r.partly ? `, ${r.partly} partly` : ""}, confirmations ${r.confirmations.filter((x) => x.state === "open").length}/2, phase ${r.phase}`;

export interface RecordOptions {
  kv: Kv;
  fetch?: typeof fetch;
  now?: number;
  env?: Record<string, string | undefined>;
  /** Record even if the last read is recent (a manual run). */
  force?: boolean;
  /** Test seam: the gate to record instead of fetching the macro block. */
  gate?: MacroGate;
}
export type RecordResult =
  | { status: "skipped"; reason: string; last: LoggedRead | null }
  | { status: "degraded"; reason: string }
  | { status: "recorded"; read: LoggedRead; changes: GateChange[]; alerted: boolean; baseline: boolean };

export const everyWeeks = (env?: Record<string, string | undefined>) => (env?.GATE_EVERY_WEEKS?.trim() === "2" ? 2 : 1);

/** The weekly job: read the gate, store it, alert on a change. */
export async function recordGate(o: RecordOptions): Promise<RecordResult> {
  const now = o.now ?? Date.now();
  const at = new Date(now).toISOString();
  const log = await readGateLog(o.kv);
  const last = log.reads[0] ?? null;
  // A day of slack so a schedule that fires a little early still runs.
  const minMs = (7 * everyWeeks(o.env) - 1) * DAY;
  if (!o.force && last && now - Date.parse(last.at) < minMs) return { status: "skipped", reason: `last read ${last.at}`, last };

  const gate = o.gate ?? (await getMacro(o.fetch ?? fetch, new Date(now), true)).gate;
  if (gate.of < MIN_OF) {
    const reason = `only ${gate.of} of 7 conditions had inputs; nothing stored`;
    await o.kv.set(GATE_LOG_KEY, { ...log, lastRunAt: at, lastStatus: `degraded: ${reason}` });
    return { status: "degraded", reason };
  }

  const read = toLogged(gate, at);
  const changes = last ? diffReads(last, read) : [];
  await o.kv.set(GATE_LOG_KEY, { reads: [read, ...log.reads].slice(0, LOG_MAX), lastRunAt: at, lastStatus: changes.length ? `${changes.length} change(s)` : last ? "no change" : "baseline" });

  let alerted = false;
  if (changes.length && last) {
    const text = `Five-year plan, macro gate ${read.date}: ${readSummary(read)}. Since ${last.date}: ${changes.map(changeText).join("; ")}.`;
    const n = await appendItems(
      o.kv,
      [
        deskItem({
          id: `${read.date}-gate_change`,
          kind: "gate_change",
          severity: changes.some((c) => c.kind === "phase") ? "high" : "medium",
          coin: "",
          at,
          text,
          detail: { changes, read, previous: { date: last.date, open: last.open, of: last.of, phase: last.phase, confirmed: last.confirmed } },
        }),
      ],
      at,
    );
    alerted = n > 0;
  }
  return { status: "recorded", read, changes, alerted, baseline: !last };
}
