// What the Five-year page and GET /api/v1/five-year serve: the plan (spec.ts), the live gate (src/macro.ts, 30-minute
// cache) and the weekly log (gate-log.ts), with the changes between each stored read and the one before it.
import type { Kv } from "../journal/store.ts";
import { getMacro, type MacroGate } from "../macro.ts";
import { changeText, diffReads, everyWeeks, readGateLog, type LoggedRead } from "./gate-log.ts";
import { planSpec, type PlanSpec } from "./spec.ts";

export interface LogRow {
  read: LoggedRead;
  /** Changes since the read before it; empty for the first stored read. */
  changes: string[];
}
export interface FiveYearFeed {
  plan: PlanSpec;
  gate: MacroGate | null;
  gateError: string | null;
  log: LogRow[];
  lastRunAt: string | null;
  lastStatus: string | null;
  everyWeeks: 1 | 2;
}

export async function fiveYearFeed(o: { kv: Kv; fetch?: typeof fetch; now?: number; env?: Record<string, string | undefined>; limit?: number }): Promise<FiveYearFeed> {
  const [log, macro] = await Promise.all([
    readGateLog(o.kv),
    getMacro(o.fetch ?? fetch, new Date(o.now ?? Date.now())).then(
      (m) => ({ gate: m.gate as MacroGate | null, error: null as string | null }),
      (e) => ({ gate: null, error: e instanceof Error ? e.message : String(e) }),
    ),
  ]);
  const reads = log.reads.slice(0, o.limit ?? 104);
  return {
    plan: planSpec(),
    gate: macro.gate,
    gateError: macro.error,
    log: reads.map((read, i) => {
      const prev = log.reads[i + 1];
      return { read, changes: prev ? diffReads(prev, read).map(changeText) : [] };
    }),
    lastRunAt: log.lastRunAt,
    lastStatus: log.lastStatus,
    everyWeeks: everyWeeks(o.env) as 1 | 2,
  };
}
