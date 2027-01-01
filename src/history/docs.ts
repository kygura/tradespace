// The daily copy of the key store documents into the off-server history (src/history/turso.ts, table `docs`), so a
// lost server disk can be put back with src/history/restore.ts. The server's hourly upkeep calls snapshotDocs; it
// writes at most once per UTC day (History.daily). One row per key per day, the value as the store holds it:
//   journal, journal:meta, guard:propr, desk:settings, desk:frame:htf, desk:frame:ltf    plain values
//   desk:inbox, desk:cases, goal:index, goal:d:<id>, thesis:index, thesis:s:<subject>, signals:verdicts   versioned (the value)
//   desk:modes, engine:log, engine:resting, propr:proposals                              versioned
//   desk:inbox:state, desk:roster, desk:state:<account>, guard:upkeep, journal:cooldown, agent:keys   plain
//   agent:journal (lessons, notes, reviews), branches, intel:*, research:*, server:file:desk/*   plain
//   engine:withdraw, say:standing, algo:active, engine:tickets:<account>, hl:orders:<account>   versioned
//   ledger:flow-events                                                                   plain
//   desk:setups, desk:frame:history                                                      lists, newest first
// Every goal:d:<id> and goal:chat:<id> named in goal:index and every thesis:s:<subject> named in thesis:index goes too, and the
// desk:state, engine:tickets and hl:orders of every account on desk:roster. A key the store does not hold is skipped. signals:verdicts is the slim document; the verdicts table keeps every record whole.
import type { Kv } from "../journal/store.ts";
import { chatKey, GOAL_INDEX_KEY, goalKey } from "../goals/store.ts";
import { INDEX_KEY as THESIS_INDEX_KEY } from "../thesis/store.ts";
import { VERDICT_KEY } from "../verdicts/record.ts";
import { SETUPS_KEY, SETUPS_MAX } from "../desk/setups.ts";
import { CASES_KEY } from "../desk/cases.ts";
import { INBOX_KEY } from "../desk/inbox-store.ts";
import { DESK_SETTINGS_KEY } from "../feed.ts";
import { draftsKey } from "../desk/drafts.ts";
import { FRAME_HISTORY_KEY, frameKey } from "../desk/frames.ts";
import { RESEARCH_KEY } from "../desk/research.ts";
import { AGENT_JOURNAL_KEY } from "../core/journal.ts";
import { INTEL_KEYS } from "../intel/store.ts";
import { RESEARCH_KEYS } from "../research/store.ts";
import { fileKey } from "../server/mirror.ts";
import type { DocIn, History } from "./turso.ts";

export type DocKind = "plain" | "versioned" | "list";

/** The fixed keys and how the store holds each. */
export const DOC_KEYS: ReadonlyArray<{ key: string; kind: DocKind }> = [
  { key: "journal", kind: "plain" },
  { key: "journal:meta", kind: "plain" },
  { key: "guard:propr", kind: "plain" }, // GUARD_KEY (src/guard/propr-guard.ts), not imported: it pulls the order path in
  { key: INBOX_KEY, kind: "versioned" },
  { key: SETUPS_KEY, kind: "list" },
  { key: CASES_KEY, kind: "versioned" },
  { key: DESK_SETTINGS_KEY, kind: "plain" },
  { key: frameKey("htf"), kind: "plain" },
  { key: frameKey("ltf"), kind: "plain" },
  { key: RESEARCH_KEY, kind: "versioned" },
  { key: draftsKey("htf"), kind: "versioned" },
  { key: draftsKey("ltf"), kind: "versioned" },
  { key: GOAL_INDEX_KEY, kind: "versioned" },
  { key: THESIS_INDEX_KEY, kind: "versioned" },
  { key: VERDICT_KEY, kind: "versioned" },
  // The desk's own switches and records. Named here, not imported, for the same reason as guard:propr.
  { key: "desk:modes", kind: "versioned" },
  { key: "engine:log", kind: "versioned" },
  { key: "engine:resting", kind: "versioned" },
  { key: "propr:proposals", kind: "versioned" },
  { key: "watch:lines", kind: "versioned" }, // LINES_KEY (src/watch/lines.ts)
  { key: "desk:inbox:state", kind: "plain" },
  { key: "desk:roster", kind: "plain" },
  { key: "guard:upkeep", kind: "plain" },
  { key: "journal:cooldown", kind: "plain" },
  { key: "agent:keys", kind: "plain" }, // hashes of random keys: a copy signs nobody in
  { key: AGENT_JOURNAL_KEY, kind: "plain" },
  { key: "branches", kind: "plain" },
  { key: "engine:withdraw", kind: "versioned" },
  { key: "say:standing", kind: "versioned" }, // STANDING_KEY (src/say/waiting.ts)
  { key: "algo:active", kind: "versioned" }, // ACTIVE_KEY (src/algo/store.ts): the restore puts every one back paused
  { key: "ledger:flow-events", kind: "plain" }, // LEDGER_KEY (src/flow-ledger.ts)
  { key: FRAME_HISTORY_KEY, kind: "list" },
  ...[INTEL_KEYS.thesis, INTEL_KEYS.versions, INTEL_KEYS.history, RESEARCH_KEYS.note, RESEARCH_KEYS.notes, RESEARCH_KEYS.review, RESEARCH_KEYS.reviews, RESEARCH_KEYS.head].map((key) => ({ key, kind: "plain" as const })),
  // The desk's own files, as the server copies them (src/server/main.ts deskFiles).
  ...["journal.md", "THESIS.md", "spend.json", "breakevens.json", "chases.json"].map((f) => ({ key: fileKey(`desk/${f}`), kind: "plain" as const })),
];

/** The meta row that gates the snapshot to once a UTC day. */
export const DOCS_DAILY_KEY = "docs";

/** How a key is held in the store: the fixed keys by the table above, goal and thesis
 * documents and an account's order records versioned. Null for a
 * key this snapshot never takes (the restore refuses it). */
export function docKind(key: string): DocKind | null {
  const fixed = DOC_KEYS.find((d) => d.key === key);
  if (fixed) return fixed.kind;
  if (key.startsWith("desk:state:") || key.startsWith("goal:chat:")) return "plain";
  if (key.startsWith("goal:d:") || key.startsWith("thesis:s:") || key.startsWith("engine:tickets:") || key.startsWith("hl:orders:")) return "versioned";
  return null;
}

/** One key's value as the store holds it, or null when absent (an empty list counts as absent). */
export async function readDoc(kv: Kv, key: string, kind: DocKind): Promise<unknown> {
  if (kind === "versioned") return (await kv.getVersioned(key)).value ?? null;
  if (kind === "list") {
    const items = await kv.list(key, SETUPS_MAX);
    return items.length ? items : null;
  }
  return (await kv.get(key)) ?? null;
}

/** Every key a snapshot takes now: the fixed ones, the goals goal:index names, the subjects thesis:index names
 * and the ledger and order records of every account on the roster. */
export async function docKeys(kv: Kv): Promise<Array<{ key: string; kind: DocKind; value?: unknown }>> {
  const out: Array<{ key: string; kind: DocKind; value?: unknown }> = [];
  for (const d of DOC_KEYS) out.push({ ...d, value: await readDoc(kv, d.key, d.kind) });
  const goals = (out.find((d) => d.key === GOAL_INDEX_KEY)?.value as { goals?: Array<{ id?: unknown }> } | null)?.goals;
  if (Array.isArray(goals)) for (const g of goals) if (typeof g?.id === "string" && g.id) out.push({ key: goalKey(g.id), kind: "versioned" }, { key: chatKey(g.id), kind: "plain" });
  const accounts = (out.find((d) => d.key === "desk:roster")?.value as { accounts?: Array<{ id?: unknown }> } | null)?.accounts;
  if (Array.isArray(accounts)) for (const a of accounts) if (typeof a?.id === "string" && a.id) out.push({ key: `desk:state:${a.id}`, kind: "plain" }, { key: `engine:tickets:${a.id}`, kind: "versioned" }, { key: `hl:orders:${a.id}`, kind: "versioned" });
  const subjects = (out.find((d) => d.key === THESIS_INDEX_KEY)?.value as { subjects?: Record<string, unknown> } | null)?.subjects;
  if (subjects && typeof subjects === "object") for (const id of Object.keys(subjects)) out.push({ key: `thesis:s:${id}`, kind: "versioned" });
  return out;
}

/** The snapshot rows for `now`: every key the store holds, absent ones skipped. */
export async function collectDocs(kv: Kv, now: number): Promise<DocIn[]> {
  const rows: DocIn[] = [];
  for (const d of await docKeys(kv)) {
    const value = "value" in d ? d.value : await readDoc(kv, d.key, d.kind);
    if (value != null) rows.push({ key: d.key, at: now, value });
  }
  return rows;
}

/** Writes today's snapshot if none landed yet today. Returns the keys written (null when not due, off or failed). */
export async function snapshotDocs(h: History, kv: Kv, now: number, log: (m: string) => void = () => {}): Promise<string[] | null> {
  if (!h.on) return null;
  let keys: string[] = [];
  const ran = await h.daily(DOCS_DAILY_KEY, now, async () => {
    const rows = await collectDocs(kv, now);
    keys = rows.map((r) => r.key);
    await h.docs(rows);
  });
  if (!ran) return null;
  log(`history: daily snapshot of ${keys.length} store document(s)`);
  return keys;
}
