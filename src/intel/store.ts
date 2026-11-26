// Where the regime thesis lives, on the journal's Kv (Upstash Redis on the desk, a JSON file locally):
//   intel:thesis     the current RegimeThesis
//   intel:versions   the last 12 full versions, newest first (to diff and to roll back by hand)
//   intel:history    one changelog row per version, newest first, the last 200: the long arc of the regime
//   intel:evidence   the last 200 pieces of evidence read (text cut to 4,000 characters)
//   intel:seen       evidence ids already read (the last 400), so a report is new once
//   intel:lock       { startedAt } while a rewrite runs; stale after 8 minutes
import type { Kv } from "../journal/store.ts";
import type { Evidence, HistoryEntry, RegimeThesis } from "./core/types.ts";
import { historyEntry } from "./core/build.ts";

export const INTEL_KEYS = {
  thesis: "intel:thesis",
  versions: "intel:versions",
  history: "intel:history",
  evidence: "intel:evidence",
  seen: "intel:seen",
  lock: "intel:lock",
} as const;
export const VERSIONS_KEPT = 12;
export const HISTORY_KEPT = 200;
export const EVIDENCE_KEPT = 200;
export const SEEN_KEPT = 400;
export const EVIDENCE_TEXT_KEPT = 4_000;
export const INTEL_LOCK_STALE_MS = 8 * 60_000;

const list = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

export class IntelStore {
  constructor(readonly kv: Kv) {}

  async thesis(): Promise<RegimeThesis | null> {
    const v = (await this.kv.get(INTEL_KEYS.thesis)) as RegimeThesis | null;
    return v && typeof v === "object" && typeof v.id === "string" && typeof v.version === "number" ? v : null;
  }
  async versions(): Promise<RegimeThesis[]> {
    return list<RegimeThesis>(await this.kv.get(INTEL_KEYS.versions));
  }
  async history(): Promise<HistoryEntry[]> {
    return list<HistoryEntry>(await this.kv.get(INTEL_KEYS.history));
  }
  async evidence(): Promise<Evidence[]> {
    return list<Evidence>(await this.kv.get(INTEL_KEYS.evidence));
  }
  async seen(): Promise<Set<string>> {
    return new Set(list<string>(await this.kv.get(INTEL_KEYS.seen)));
  }

  /** The new version becomes current; the old one moves into versions; its changelog row goes on top of history. */
  async save(t: RegimeThesis, extraHistory: HistoryEntry[] = []): Promise<void> {
    const versions = (await this.versions()).filter((v) => v.id !== t.id);
    await this.kv.set(INTEL_KEYS.versions, [t, ...versions].slice(0, VERSIONS_KEPT));
    const history = (await this.history()).filter((h) => h.id !== t.id && !extraHistory.some((x) => x.id === h.id));
    await this.kv.set(INTEL_KEYS.history, [historyEntry(t), ...extraHistory, ...history].slice(0, HISTORY_KEPT));
    await this.kv.set(INTEL_KEYS.thesis, t);
  }

  async remember(ev: Evidence[]): Promise<void> {
    if (!ev.length) return;
    const ids = new Set(ev.map((e) => e.id));
    const prev = (await this.evidence()).filter((e) => !ids.has(e.id));
    const slim = ev.map((e) => ({ ...e, text: e.text.length > EVIDENCE_TEXT_KEPT ? `${e.text.slice(0, EVIDENCE_TEXT_KEPT)}…` : e.text }));
    await this.kv.set(INTEL_KEYS.evidence, [...slim, ...prev].slice(0, EVIDENCE_KEPT));
    const seen = list<string>(await this.kv.get(INTEL_KEYS.seen)).filter((id) => !ids.has(id));
    await this.kv.set(INTEL_KEYS.seen, [...ids, ...seen].slice(0, SEEN_KEPT));
  }

  async lock(now: number): Promise<boolean> {
    const v = (await this.kv.get(INTEL_KEYS.lock)) as { startedAt?: string } | null;
    if (v?.startedAt && now - Date.parse(v.startedAt) < INTEL_LOCK_STALE_MS) return false;
    await this.kv.set(INTEL_KEYS.lock, { startedAt: new Date(now).toISOString() });
    return true;
  }
  unlock(): Promise<void> {
    return this.kv.set(INTEL_KEYS.lock, null);
  }
}
