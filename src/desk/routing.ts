// Setups this process is sending right now, and what is left of one whose send a restart cut off. A setup is marked fired
// ("routing") before anything goes out, so it is never sent twice; if the process dies there, the mark stays and nobody
// knows what went out. The engine's own log is the first place to look.
import type { Kv } from "../journal/store.ts";
import { readLog, type ExecResult } from "../engine/executor.ts";
import type { ManualSetup } from "./inbox.ts";

export const ROUTING = "routing";
/** Another process may still be sending (a deploy overlaps the old one), so a mark is left alone this long. */
const ORPHAN_AFTER_MS = 5 * 60_000;

const sending = new Set<string>();

/** Runs the send with the setup held as ours. */
export async function whileRouting<T>(id: string, fn: () => Promise<T>): Promise<T> {
  sending.add(id);
  try {
    return await fn();
  } finally {
    sending.delete(id);
  }
}

export const isRouting = (s: ManualSetup) => s.fired?.lines.length === 1 && s.fired.lines[0] === ROUTING;
export const isOrphan = (s: ManualSetup, now: number) => isRouting(s) && !sending.has(s.id) && now - Date.parse(s.fired!.at) >= ORPHAN_AFTER_MS;

/** What the engine logged for this setup's coin and side since it was marked. */
export async function loggedFor(kv: Kv, s: ManualSetup): Promise<ExecResult[]> {
  const since = Date.parse(s.fired!.at);
  const until = since + ORPHAN_AFTER_MS;
  return (await readLog(kv)).filter((r) => r.coin === s.coin && r.side === s.side && Date.parse(r.at) >= since && Date.parse(r.at) <= until);
}
