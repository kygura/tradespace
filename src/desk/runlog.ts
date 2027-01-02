// What the desk holds, why, and what it waits for, as the last runs left it. The routine reads it at the start of every
// run and writes it at the end. Private: unlike the relay it may name accounts. The live accounts stay the truth.
import { z } from "zod";
import type { Kv } from "../journal/store.ts";

export const RUNLOG_KEY = "desk:runlog";
export const RUNLOG_KEPT = 30;
const lines = z.array(z.string().trim().min(1).max(400)).max(40);
export const RunLogSchema = z.strictObject({
  /** Positions and resting orders, each with its account, size, stop and thesis. */
  holds: lines,
  /** What changed this run and why. */
  did: lines,
  /** What it waits for, and what would cancel each. */
  waiting: lines,
});
export type RunLogEntry = z.infer<typeof RunLogSchema> & { at: string };

export async function readRunLog(kv: Kv): Promise<RunLogEntry[]> {
  const v = await kv.get(RUNLOG_KEY);
  return Array.isArray(v) ? (v as RunLogEntry[]) : [];
}
export async function writeRunLog(kv: Kv, raw: unknown, now: number): Promise<RunLogEntry> {
  const e = { at: new Date(now).toISOString(), ...RunLogSchema.parse(raw) };
  for (let i = 0; i < 6; i++) {
    const { value, version } = await kv.getVersioned(RUNLOG_KEY);
    if (await kv.setIfVersion(RUNLOG_KEY, version, [e, ...(Array.isArray(value) ? value : [])].slice(0, RUNLOG_KEPT))) return e;
  }
  throw new Error("the run log kept changing");
}
