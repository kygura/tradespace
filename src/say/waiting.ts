// "If top traders turn net short ETH, close half my long": an instruction that waits for something the watch measures.
// It only ever gets out of a trade or moves its exits, once, for the position it was given for, until its end date.
//
//   the watch's tick (about every 5 min)   looks at each condition on its own tape (src/thesis/checks.ts) and marks one that
//                                          BECOMES true. No data is never a yes. One that was true from the start ends unused:
//                                          "if funding turns negative" said while it is negative is not what was meant.
//   the algo loop (every 5 s)              carries a marked one out. On paper it acts. On a real account it never sends: it
//                                          does what the same press on the owner's screen would (a proposal on auto, a note
//                                          elsewhere), and tells them.
//
// The words are kept as they were said, with who said them and when. Real and paper sit in their own stores.
//
// This file is the list and the watch's part. The watch's image installs no packages, so nothing here may import one;
// adding one and carrying it out are in standing.ts.
import type { Kv } from "../journal/store.ts";
import { evaluateCheck, type Tape } from "../thesis/checks.ts";
import type { ThesisCheck } from "../thesis/contract.ts";
import { appendItems, deskItem } from "../watch/queue.ts";
import type { Out } from "./intent.ts";

export const STANDING_KEY = "say:standing";
export const DONE_KEY = "say:standing:done";
export const DONE_KEPT = 50;

export type Standing = {
  id: string;
  created: string;
  expires: string;
  by: { keyId: string; name: string };
  account: string;
  /** As it was said. */
  text: string;
  /** What it does, and what it waits for. */
  words: string;
  when: string;
  action: Out;
  positionId: string;
  coin: string;
  check: ThesisCheck;
  state: "watching" | "met" | "acting";
  /** The condition was seen to be false, so that it can become true. */
  armed: boolean;
  lookedAt: string | null;
  /** What the last look found, or that there was no data. */
  saw: string | null;
  metAt?: string;
  actingAt?: string;
};
export type Ended = Omit<Standing, "state"> & { ended: string; outcome: "done" | "asked" | "expired" | "already" | "failed" | "removed"; why: string };

const listOf = (v: unknown): Standing[] => (Array.isArray(v) ? (v as Standing[]) : []);
export const standing = async (kv: Kv): Promise<Standing[]> => listOf((await kv.getVersioned(STANDING_KEY)).value);
export async function change<T>(kv: Kv, fn: (l: Standing[]) => { list: Standing[]; value: T } | null): Promise<T | null> {
  for (let i = 0; i < 20; i++) {
    const { value, version } = await kv.getVersioned(STANDING_KEY);
    const r = fn(structuredClone(listOf(value)));
    if (!r) return null;
    if (await kv.setIfVersion(STANDING_KEY, version, r.list)) return r.value;
  }
  throw new Error("the waiting instructions kept changing: try again");
}
/** Takes one off the list and keeps it with how it ended; null when another process had it already. */
export async function end(kv: Kv, id: string, outcome: Ended["outcome"], why: string, now: number): Promise<Ended | null> {
  const x = await change(kv, (l) => (l.some((s) => s.id === id) ? { list: l.filter((s) => s.id !== id), value: l.find((s) => s.id === id)! } : null));
  if (!x) return null;
  const { state: _s, ...rest } = x;
  const e: Ended = { ...rest, ended: new Date(now).toISOString(), outcome, why };
  await kv.push(DONE_KEY, e, DONE_KEPT);
  return e;
}

/** Tells the owner how a real account's instruction ended. */
export const tell = (kv: Kv, e: Ended, o: { proposalId?: string; quiet?: boolean } = {}) =>
  appendItems(kv, [deskItem({
    ...(o.proposalId ? { id: `engine-proposed-${o.proposalId}`, kind: "order_proposed" as const } : { id: `say-${e.id}`, kind: "manual_order" as const }), severity: "high", coin: e.coin, at: e.ended,
    text: `${e.words}. You asked for this if ${e.when} ("${e.text}"). ${e.why}`, detail: { standing: e.id, account: e.account, outcome: e.outcome, ...(o.proposalId ? { proposalId: o.proposalId } : {}) }, ...(o.quiet ? { recordOnly: true } : {}),
  })], e.ended);

/** The watch's part, once a tick. `paper`: this store is the paper account's, which tells nobody. */
export async function lookAtStanding(kv: Kv, tape: Tape, o: { paper?: boolean } = {}): Promise<{ looked: number; met: number }> {
  const all = (await standing(kv)).filter((s) => s.state === "watching");
  if (!all.length) return { looked: 0, met: 0 };
  const at = new Date(tape.now).toISOString();
  const over: Array<[string, "expired" | "already", string]> = [];
  let met = 0;
  await change(kv, (l) => {
    over.length = 0;
    met = 0;
    for (const s of l) {
      if (s.state !== "watching") continue;
      if (!(Date.parse(s.expires) > tape.now)) {
        over.push([s.id, "expired", "It never happened before the end date."]);
        continue;
      }
      const r = evaluateCheck(s.check, tape);
      s.lookedAt = at;
      s.saw = r.evidence ? `${r.evidence.value} (${r.evidence.source.label})` : "no data";
      if (r.status === "contradicted") s.armed = true;
      if (r.status !== "supported") continue;
      if (!s.armed) over.push([s.id, "already", `It was already so at the first look: ${s.saw}. Nothing was done.`]);
      else {
        s.state = "met";
        s.metAt = at;
        met++;
      }
    }
    return { list: l, value: null };
  });
  for (const [id, outcome, why] of over) {
    const e = await end(kv, id, outcome, why, tape.now);
    if (e && !o.paper) await tell(kv, e, { quiet: outcome === "expired" });
  }
  return { looked: all.length, met };
}
