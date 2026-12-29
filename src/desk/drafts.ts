// Plans a view suggests (docs/setups.md). The routine sends them with the HTF or LTF document; each is a whole plan in
// plan_write's shape and does nothing until the owner starts it. Kept beside the view, not as goals, so they are never
// watched, reviewed or carried out.
//
// Store key: desk:drafts:<view>  { at, items: Draft[], gone: string[] }, written by compare-and-set.
import { createHash } from "node:crypto";
import { InputError } from "../core/risk.ts";
import { GoalInputError } from "../goals/contract.ts";
import { goalService, viewOf, type GoalView } from "../goals/service.ts";
import type { Kv } from "../journal/store.ts";
import { PAPER_ID } from "../paper/kv.ts";
import { FRAMES, type Frame } from "./frames.ts";
import { VIEW_CHARTS, viewOfChart } from "./views.ts";

export const draftsKey = (f: Frame) => `desk:drafts:${f}`;
/** What the store holds for one view, in characters. There is no limit on how many. */
const DRAFTS_MAX_CHARS = 60_000;

type Raw = Record<string, unknown>;
export interface Draft {
  id: string;
  /** When the view first suggested it. */
  at: string;
  /** What makes it the same draft: the trade, its steps and what ends it. Its words and last day may differ. */
  key: string;
  plan: Raw;
}
interface DraftDoc {
  at: string;
  items: Draft[];
  /** Keys the owner dropped or started. Kept while the view repeats them, so they don't come back. */
  gone: string[];
}
export interface DraftView {
  id: string;
  frame: Frame;
  at: string;
  goal: GoalView;
}

const sorted = (x: unknown): unknown =>
  Array.isArray(x) ? x.map(sorted) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sorted(v)])) : x;
const day = (iso: string) => iso.slice(0, 10);

/** The plan a draft would become. Throws when it no longer stands: its last day has passed, or its thesis closed. */
const build = (kv: Kv, frame: Frame, d: Pick<Draft, "at" | "plan">, now: number, x: Parameters<ReturnType<typeof goalService>["buildPlan"]>[2]) =>
  goalService(kv, () => now).buildPlan({ ...d.plan, said: `Suggested by the ${frame.toUpperCase()} view on ${day(d.at)}. You started it.` }, "operator", { ...x, view: { frame, at: d.at } });
const PAPER = { account: PAPER_ID, open: null };

async function read(kv: Kv, f: Frame): Promise<{ doc: DraftDoc; version: number }> {
  const { value, version } = await kv.getVersioned(draftsKey(f));
  const v = value as DraftDoc | null;
  return { doc: { at: v?.at ?? "", items: v?.items ?? [], gone: v?.gone ?? [] }, version };
}
async function change(kv: Kv, f: Frame, fn: (d: DraftDoc) => DraftDoc | null): Promise<void> {
  for (let i = 0; i < 10; i++) {
    const { doc, version } = await read(kv, f);
    const next = fn(doc);
    if (!next || (await kv.setIfVersion(draftsKey(f), version, next))) return;
  }
  throw new Error("the suggestions kept changing: try again");
}

/** Reads the drafts sent with a view, all or none. `tracked`: the coins the watch follows.
 * `storiesOk` throws on a narrative that isn't open on the coin. */
export async function parseDrafts(kv: Kv, frame: Frame, raw: unknown, tracked: readonly string[], now: number, storiesOk: (slugs: readonly string[], coin: string) => Promise<void>): Promise<Draft[]> {
  if (!Array.isArray(raw)) throw new InputError("drafts: a list of plans, or leave it out to keep the ones there");
  if (JSON.stringify(raw).length > DRAFTS_MAX_CHARS) throw new InputError(`drafts: at most ${DRAFTS_MAX_CHARS} characters in all`);
  const at = new Date(now).toISOString();
  const out: Draft[] = [];
  for (const [i, x] of raw.entries()) {
    const f = `drafts[${i}]`;
    if (!x || typeof x !== "object" || Array.isArray(x)) throw new InputError(`${f}: an object`);
    for (const k of ["account", "said"]) if (k in x) throw new InputError(`${f}.${k}: leave it out. A draft has no account, and nobody said it`);
    const plan = x as Raw;
    try {
      const p = (await build(kv, frame, { at, plan }, now, PAPER)).plan!;
      if (viewOfChart(p.timeframe) !== frame) throw new InputError(`timeframe: the ${frame.toUpperCase()} view covers ${VIEW_CHARTS[frame].join(", ")}`);
      if (!tracked.includes(p.coin)) throw new InputError(`coin: the watch doesn't follow ${p.coin}. It follows ${tracked.join(", ")}`);
      await storiesOk(p.narratives ?? [], p.coin);
      const rules = (list: unknown) => (Array.isArray(list) ? list : []).map((c: Raw) => c.check);
      const steps = (plan.steps as Raw[]).map((s) => [s.do, s.wait_days ?? 0, rules(s.waits)]);
      const key = createHash("sha256").update(JSON.stringify(sorted([p.coin, p.side, p.timeframe, p.on_end, plan.thesis_ref ?? null, rules(plan.ends), steps]))).digest("hex").slice(0, 16);
      if (!out.some((d) => d.key === key)) out.push({ id: `draft-${frame}-${key.slice(0, 8)}`, at, key, plan });
    } catch (e) {
      if (e instanceof InputError || e instanceof GoalInputError) throw new InputError(`${f}.${e.message}`);
      throw e;
    }
  }
  return out;
}

const names = (d: Draft) => JSON.stringify(d.plan.narratives ?? []);
/** Puts the view's new list in place of the last one. The same draft stays as it was, but for the narratives it names. */
export async function fileDrafts(kv: Kv, frame: Frame, sent: readonly Draft[], now: number): Promise<{ new: string[]; same: string[]; withdrawn: string[]; dropped: string[] }> {
  let out = { new: [] as string[], same: [] as string[], withdrawn: [] as string[], dropped: [] as string[] };
  await change(kv, frame, (doc) => {
    const was = new Map(doc.items.map((d) => [d.key, d]));
    const gone = doc.gone.filter((k) => sent.some((d) => d.key === k));
    // One whose last day has passed is new again when it comes back with a later one.
    const stands = (d: Draft | undefined) => (d && String(d.plan.until) >= day(new Date(now).toISOString()) ? d : undefined);
    const items = sent.filter((d) => !gone.includes(d.key)).map((d) => {
      const old = stands(was.get(d.key));
      return !old ? d : names(old) === names(d) ? old : { ...old, plan: { ...old.plan, narratives: d.plan.narratives ?? [] } };
    });
    out = {
      new: items.filter((d) => !stands(was.get(d.key))).map((d) => d.id),
      same: items.filter((d) => stands(was.get(d.key))).map((d) => d.id),
      withdrawn: doc.items.filter((d) => !sent.some((x) => x.key === d.key)).map((d) => d.id),
      dropped: sent.filter((d) => gone.includes(d.key)).map((d) => d.id),
    };
    if (!out.new.length && !out.withdrawn.length && gone.length === doc.gone.length && items.every((d) => was.get(d.key) === d)) return null;
    return { at: new Date(now).toISOString(), items, gone };
  });
  return out;
}

/** The drafts that still stand, as plans that haven't started. */
export async function readDrafts(kv: Kv, now: number): Promise<DraftView[]> {
  const out: DraftView[] = [];
  for (const frame of FRAMES)
    for (const d of (await read(kv, frame)).doc.items) {
      const doc = await build(kv, frame, d, now, PAPER).catch((e) => {
        if (e instanceof GoalInputError) return null;
        throw e;
      });
      if (doc) out.push({ id: d.id, frame, at: d.at, goal: viewOf({ ...doc, goal: { ...doc.goal, id: d.id } }, now) });
    }
  return out;
}
/** As the routine sent them, for the view's next rewrite. */
export const sentDrafts = async (kv: Kv, frame: Frame) => (await read(kv, frame)).doc.items.map(({ key: _k, ...d }) => d);

const frameOfDraft = (id: string): Frame => {
  const f = FRAMES.find((x) => id.startsWith(`draft-${x}-`));
  if (!f) throw new InputError("no such suggestion");
  return f;
};
/** One draft as plan_write takes it, with the view it came from. */
export async function draftToStart(kv: Kv, id: string): Promise<{ plan: Raw; view: { frame: Frame; at: string } }> {
  const frame = frameOfDraft(id);
  const d = (await read(kv, frame)).doc.items.find((x) => x.id === id);
  if (!d) throw new InputError("That suggestion is gone: the view was rewritten, or it was started or dropped.");
  return { plan: { ...d.plan, said: `Suggested by the ${frame.toUpperCase()} view on ${day(d.at)}. You started it.` }, view: { frame, at: d.at } };
}
/** Takes one off, started or dropped. It doesn't come back while the view repeats it. */
export const takeOff = (kv: Kv, id: string): Promise<void> =>
  change(kv, frameOfDraft(id), (doc) => {
    const d = doc.items.find((x) => x.id === id);
    return d ? { ...doc, items: doc.items.filter((x) => x !== d), gone: [...doc.gone, d.key] } : null;
  });
