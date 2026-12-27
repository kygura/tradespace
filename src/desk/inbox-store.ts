// The setups inbox's store, without the input schemas: the watch (src/desk/timing.ts) reads and writes it too, and the
// watch's image installs no packages (zod lives in inbox.ts). src/desk/inbox.ts re-exports all of it.
import type { Kv } from "../journal/store.ts";
import type { InboxDoc, ManualSetup } from "./inbox.ts";

export const INBOX_KEY = "desk:inbox";
export const INBOX_STATE_KEY = "desk:inbox:state";
export const INBOX_MAX = 300;

export const SETUP_STATES = ["logged", "armed", "held", "fired", "skipped", "open", "closed", "cancelled", "expired"] as const;
export type SetupState = (typeof SETUP_STATES)[number];
/** States the desk still acts on. */
export const LIVE_STATES: readonly SetupState[] = ["logged", "armed", "held"];

export class SetupError extends Error {
  constructor(message: string, readonly code: "not_found" | "bad_state" | "conflict" = "bad_state") {
    super(message);
  }
}

const iso = (ms: number) => new Date(ms).toISOString();

const isDoc = (v: unknown): v is InboxDoc => !!v && typeof v === "object" && Array.isArray((v as InboxDoc).items);
export const emptyInbox = (): InboxDoc => ({ items: [], updatedAt: null });

export async function readInbox(kv: Kv): Promise<InboxDoc> {
  const { value } = await kv.getVersioned(INBOX_KEY);
  return isDoc(value) ? { ...emptyInbox(), ...value } : emptyInbox();
}

const seenInbox = new WeakMap<Kv, { version: number; doc: InboxDoc }>();
/** readInbox for a poll: the whole document only when its version moved since this process last read it, one small
 * command otherwise. The desk's 1m pass read the 26 KB document every minute, about 1.5 MB an hour of the store's
 * bandwidth, for a document that changes a few times a day. */
export async function readInboxIfMoved(kv: Kv): Promise<InboxDoc> {
  const v = await kv.version(INBOX_KEY);
  const had = seenInbox.get(kv);
  if (had && v > 0 && had.version === v) return had.doc;
  const { value, version } = await kv.getVersioned(INBOX_KEY);
  const doc = isDoc(value) ? { ...emptyInbox(), ...value } : emptyInbox();
  seenInbox.set(kv, { version, doc });
  return doc;
}

/** Read, change, compare-and-set; re-read on a lost race. `fn` returns the next doc, or null for no write. */
export async function changeInbox<T>(kv: Kv, now: number, fn: (doc: InboxDoc) => { doc: InboxDoc | null; out: T }): Promise<T> {
  for (let i = 0; i < 8; i++) {
    const { value, version } = await kv.getVersioned(INBOX_KEY);
    const cur = isDoc(value) ? { ...emptyInbox(), ...value } : emptyInbox();
    const r = fn(cur);
    if (!r.doc) return r.out;
    const doc: InboxDoc = { ...r.doc, items: capInbox(r.doc.items), updatedAt: iso(now) };
    if (await kv.setIfVersion(INBOX_KEY, version, doc)) return r.out;
  }
  throw new SetupError("the setups inbox kept changing; retry", "conflict");
}

/** Finished plans of the chart readers kept here. The trade record keeps what came of each; here they only show a plan's
 * earlier versions, and the whole document is read each time it moves. */
export const PLANS_KEPT = 60;
/** Past INBOX_MAX the oldest finished setups go first; live and open ones are kept. Order kept (newest first). */
export function capInbox(all: ManualSetup[]): ManualSetup[] {
  let over = 0;
  const items = all.filter((x) => x.plan?.from !== "reader" || !(x.state === "cancelled" || x.state === "expired") || ++over <= PLANS_KEPT);
  if (items.length <= INBOX_MAX) return items;
  const keep = new Set(items.filter((x) => LIVE_STATES.includes(x.state) || x.state === "open" || (x.conjecture?.live && x.conjecture.live.phase !== "done")).map((x) => x.id));
  const done = items.filter((x) => !keep.has(x.id));
  const drop = new Set(done.slice(Math.max(0, done.length - (items.length - INBOX_MAX))).map((x) => x.id));
  return items.filter((x) => !drop.has(x.id));
}

