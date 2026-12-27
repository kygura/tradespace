// What the desk has Claude write by itself, over the API or by the routine: the regime thesis once a day, the desk note
// once a day and the weekly review on Mondays. They ride on the scan's schedule (src/journal/app.ts cronScan): the first scan at or after the hour asks, once a
// day each. AI_SCHEDULE=off stops them; the buttons stay.
import type { Kv } from "../journal/store.ts";
import { AskBusy, type AskKind, type AskView } from "./service.ts";

const DAY = 86_400_000;
type Job = { kind: Extract<AskKind, "note" | "review" | "thesis">; hour: number; weekday?: number };
/** UTC, on the scan's own slots. The thesis is written in the evening, when the day's reports are out, so the morning's
 * note reads a fresh one. Every routine run ends in a phone push, so none falls in the owner's night. The page says when the next
 * note comes (web/src/lib/research.ts NOTE_UTC). */
export const ASK_JOBS: readonly Job[] = [
  { kind: "note", hour: 9 },
  { kind: "review", hour: 9, weekday: 1 },
  { kind: "thesis", hour: 21 },
];

export async function askDue(o: { kv: Kv; env: Record<string, string | undefined>; now: number; ask: (kind: Job["kind"]) => Promise<AskView | "written"> }): Promise<string[]> {
  if (o.env.AI_SCHEDULE?.trim().toLowerCase() === "off") return [];
  const d = new Date(o.now);
  const day = d.toISOString().slice(0, 10);
  const out: string[] = [];
  for (const j of ASK_JOBS) {
    if (d.getUTCHours() < j.hour || (j.weekday != null && d.getUTCDay() !== j.weekday)) continue;
    const mark = `ask:due:${j.kind}:${day}`;
    if (!(await o.kv.setNx(mark, true, 2 * DAY))) continue;
    try {
      const a = await o.ask(j.kind);
      if (a === "written") {
        out.push(`${j.kind}: written`);
        continue;
      }
      // It definitely didn't start: the next scan tries again.
      if (a.state === "failed") await o.kv.del(mark);
      out.push(`${j.kind}: ${a.state === "failed" ? `not asked (${a.error})` : "asked"}`);
    } catch (e) {
      if (!(e instanceof AskBusy)) await o.kv.del(mark);
      out.push(`${j.kind}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}
