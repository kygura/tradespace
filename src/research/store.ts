// Where research is kept (docs/research-spec.md, "Storage"), on the journal's Kv:
//   research:note / research:notes      the latest DeskNote, and the last 14 (newest first)
//   research:review / research:reviews  the latest WeeklyReview, and the last 8
//   research:head                       { note, review }: each latest one's { id, created } only, written with them, so
//                                       the page's state poll reads a few bytes instead of both whole documents
//   research:lock:note / :review        { startedAt } while a generation runs, so two don't run at once; stale after 6 min
// The lock is a read-then-write on the Kv (no compare-and-set), plus an in-process guard: good enough for one person
// pressing a button and a daily cron, not a distributed mutex.
import type { Kv } from "../journal/store.ts";
import type { DeskNote, ResearchKind, WeeklyReview } from "./types.ts";

export const RESEARCH_KEYS = {
  note: "research:note",
  notes: "research:notes",
  review: "research:review",
  reviews: "research:reviews",
  head: "research:head",
  lock: (k: ResearchKind) => `research:lock:${k}`,
} as const;
export const NOTES_KEPT = 14;
export const REVIEWS_KEPT = 8;
export const LOCK_STALE_MS = 6 * 60_000;
/** On-demand runs: not again within this long of the last one. */
export const MIN_GAP_MS = 30 * 60_000;
/** A head built from the whole documents (first read after a deploy, before any save wrote one) is kept this long; a
 * save writes it with no expiry. */
export const HEAD_HEAL_MS = 30 * 24 * 3_600_000;

export type ResearchRef = { id: string; created: string };
export type ResearchHead = { note: ResearchRef | null; review: ResearchRef | null };

const refOf = (v: unknown): ResearchRef | null => {
  const x = v as Partial<ResearchRef> | null;
  return x && typeof x === "object" && typeof x.id === "string" && typeof x.created === "string" ? { id: x.id, created: x.created } : null;
};
const headOf = (v: unknown): ResearchHead | null => {
  const x = v as Partial<ResearchHead> | null;
  return x && typeof x === "object" && !Array.isArray(x) && "note" in x && "review" in x ? { note: refOf(x.note), review: refOf(x.review) } : null;
};

type Lock = { startedAt: string };
const held = new WeakMap<Kv, Set<ResearchKind>>();

export class ResearchStore {
  constructor(readonly kv: Kv) {}

  async latestNote(): Promise<DeskNote | null> {
    const v = (await this.kv.get(RESEARCH_KEYS.note)) as DeskNote | null;
    return v && typeof v === "object" && typeof v.id === "string" ? v : null;
  }
  async latestReview(): Promise<WeeklyReview | null> {
    const v = (await this.kv.get(RESEARCH_KEYS.review)) as WeeklyReview | null;
    return v && typeof v === "object" && typeof v.id === "string" ? v : null;
  }
  async latest(kind: ResearchKind): Promise<{ id: string; created: string } | null> {
    const v = kind === "note" ? await this.latestNote() : await this.latestReview();
    return v ? { id: v.id, created: v.created } : null;
  }

  /** Both latest ones' { id, created }, from research:head. Without it (before the first save since it was added) they
   * come from the whole documents, and that head is stored, unless a save wrote one meanwhile, so the next read is small. */
  async heads(): Promise<ResearchHead> {
    const h = headOf(await this.kv.get(RESEARCH_KEYS.head));
    if (h) return h;
    const built = await this.#build();
    await this.kv.setNx(RESEARCH_KEYS.head, built, HEAD_HEAL_MS).catch(() => false);
    return built;
  }
  async #build(): Promise<ResearchHead> {
    const [note, review] = await Promise.all([this.latest("note"), this.latest("review")]);
    return { note, review };
  }

  async #push<T extends { id: string; created: string }>(kind: ResearchKind, latestKey: string, listKey: string, keep: number, item: T) {
    const prev = await this.kv.get(listKey);
    const list = (Array.isArray(prev) ? (prev as T[]) : []).filter((x) => x && x.id !== item.id);
    await this.kv.set(listKey, [item, ...list].slice(0, keep));
    await this.kv.set(latestKey, item);
    // The latest one is saved first, so a head built from the documents already holds it.
    const head = headOf(await this.kv.get(RESEARCH_KEYS.head)) ?? (await this.#build());
    await this.kv.set(RESEARCH_KEYS.head, { ...head, [kind]: { id: item.id, created: item.created } });
  }
  saveNote(n: DeskNote) {
    return this.#push("note", RESEARCH_KEYS.note, RESEARCH_KEYS.notes, NOTES_KEPT, n);
  }
  saveReview(r: WeeklyReview) {
    return this.#push("review", RESEARCH_KEYS.review, RESEARCH_KEYS.reviews, REVIEWS_KEPT, r);
  }
  async notes(): Promise<DeskNote[]> {
    const v = await this.kv.get(RESEARCH_KEYS.notes);
    return Array.isArray(v) ? (v as DeskNote[]) : [];
  }
  async reviews(): Promise<WeeklyReview[]> {
    const v = await this.kv.get(RESEARCH_KEYS.reviews);
    return Array.isArray(v) ? (v as WeeklyReview[]) : [];
  }

  /** A generation of this kind started less than 6 minutes ago and hasn't finished. */
  async running(kind: ResearchKind, now: number): Promise<boolean> {
    if (held.get(this.kv)?.has(kind)) return true;
    const l = (await this.kv.get(RESEARCH_KEYS.lock(kind))) as Lock | null;
    const at = l && typeof l.startedAt === "string" ? Date.parse(l.startedAt) : NaN;
    return Number.isFinite(at) && now - at < LOCK_STALE_MS;
  }

  /** Take the lock, or null when one is running. Pass the result to `release`. */
  async acquire(kind: ResearchKind, now: number): Promise<Lock | null> {
    if (await this.running(kind, now)) return null;
    const set = held.get(this.kv) ?? new Set();
    held.set(this.kv, set);
    set.add(kind);
    const lock = { startedAt: new Date(now).toISOString() };
    try {
      await this.kv.set(RESEARCH_KEYS.lock(kind), lock);
    } catch (e) {
      set.delete(kind);
      throw e;
    }
    return lock;
  }

  /** Clears the lock if it is still ours (a stale one taken over by another run is left alone). */
  async release(kind: ResearchKind, lock: Lock): Promise<void> {
    held.get(this.kv)?.delete(kind);
    const cur = (await this.kv.get(RESEARCH_KEYS.lock(kind))) as Lock | null;
    if (cur?.startedAt === lock.startedAt) await this.kv.set(RESEARCH_KEYS.lock(kind), null);
  }

  /** When the next button run (the review) is allowed, or null when it is now. */
  async tooSoon(kind: ResearchKind, now: number): Promise<{ last_created: string; retry_at: string } | null> {
    const l = await this.latest(kind);
    const at = l ? Date.parse(l.created) : NaN;
    if (!Number.isFinite(at) || now - at >= MIN_GAP_MS) return null;
    return { last_created: l!.created, retry_at: new Date(at + MIN_GAP_MS).toISOString() };
  }
}
