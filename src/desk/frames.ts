// The facts about the whole market that every asset's research reads: HTF (what holds over days and weeks) and LTF (what
// holds today). Each is the full markdown, overwritten on every update. What the desk thinks of one asset, its bias and its
// levels are in that asset's own research (research.ts), and code reads neither out of these two.
//
// The desk calls no model in routine mode, so the "tradespace events" routine writes them through the agent API
// (PUT /api/v1/frames/:frame). The desk reads them into every wake's snapshot and asks for a rewrite when one is due:
// HTF every DESK_HTF_EVERY (default 1d), LTF every DESK_LTF_EVERY (default 4h), written as timeframes. The web app shows
// both on Today and on Research, Plans (docs/setups.md). No Propr or exchange key is involved: they keep updating whatever firm keys are set.
//
// Store keys (Upstash): desk:frame:htf and desk:frame:ltf (the current document), desk:frame:history (the last
// FRAME_HISTORY_MAX revisions of both, newest first), desk:frames:ver (a counter bumped after every document, Glassnode
// read or early-rewrite write, so the page's poll of GET /api/frames asks one small number and answers 304 when it
// did not move).
import type { Kv } from "../journal/store.ts";
import { InputError } from "../core/risk.ts";
import { formatTimeframe, parseTimeframe } from "../timeframe.ts";
import { LOOK_EVERY_MIN, parsePage, SOURCE_STALE_MIN, type GlassnodePage } from "./glassnode.ts";

type Env = Record<string, string | undefined>;

export const FRAMES = ["htf", "ltf"] as const;
export type Frame = (typeof FRAMES)[number];
export const FRAME_MAX_CHARS = 8000;
export const FRAME_HISTORY_KEY = "desk:frame:history";
export const FRAME_HISTORY_MAX = 300;
export const frameKey = (f: Frame) => `desk:frame:${f}`;
/** An early-rewrite request for a frame: newer than the document, it makes the frame due now (a new source report). */
export const earlyKey = (f: Frame) => `desk:frame:${f}:early`;
export type EarlyRequest = { at: string; id: string; reason: string };

/** The frames' version: bumped after every write below, read before the documents (src/journal/etag.ts). */
export const FRAMES_VER_KEY = "desk:frames:ver";
export const framesVersion = async (kv: Kv): Promise<number> => Number(await kv.get(FRAMES_VER_KEY)) || 0;
/** After the write it counts, never before: a reader that sees the new number then reads the new documents. A failed
 * bump leaves the write in place; the page catches up on the next write or when a document comes due. */
export async function bumpFrames(kv: Kv): Promise<void> {
  await kv.incr(FRAMES_VER_KEY).catch((e: unknown) => console.warn(`desk:frames:ver not bumped: ${e instanceof Error ? e.message : e}`));
}

/** Ask for an early rewrite of a frame. */
export async function writeEarly(kv: Kv, f: Frame, req: EarlyRequest): Promise<void> {
  await kv.set(earlyKey(f), req);
  await bumpFrames(kv);
}

export const FRAME_LABEL: Record<Frame, string> = { htf: "HTF (1d / 4h)", ltf: "LTF (1h / 15m)" };

/** The default rewrite cadence, as timeframes. */
export const FRAME_EVERY_DEFAULT: Record<Frame, string> = { htf: "1d", ltf: "4h" };

export interface FrameDoc {
  /** When its data is from, on a text built from something older than its writing, such as a report. */
  asOf?: string;
  frame: Frame;
  markdown: string;
  /** Why it changed, one line. */
  reason: string;
  at: string;
  /** Who wrote it: "routine", or the key's name. */
  by: string;
}

export interface FrameView {
  frame: Frame;
  label: string;
  doc: FrameDoc | null;
  /** The cadence, as a timeframe ("4h"). */
  every: string;
  /** Minutes since the last write, or since the data it was built from; null when never written. */
  ageMin: number | null;
  /** True when it was never written, is older than its cadence, or an early rewrite was asked for since it was written. */
  due: boolean;
  /** The early-rewrite request that made it due, when one did. */
  early?: EarlyRequest;
}

/** Minutes between rewrites per frame, from DESK_HTF_EVERY / DESK_LTF_EVERY (timeframes such as "4h", "1h"). */
export function frameCadence(env: Env): Record<Frame, number> {
  const one = (f: Frame) => {
    const raw = env[`DESK_${f.toUpperCase()}_EVERY`]?.trim();
    return (raw && parseTimeframe(raw)) || parseTimeframe(FRAME_EVERY_DEFAULT[f])!;
  };
  return { htf: one("htf"), ltf: one("ltf") };
}

export function isFrame(x: unknown): x is Frame {
  return typeof x === "string" && (FRAMES as readonly string[]).includes(x);
}

/** An asset's research must say its levels: a "## Levels" section with at least one table row. */
export function checkMarkdown(md: string, max = FRAME_MAX_CHARS): string | null {
  const t = md.trim();
  if (!t) return "the document is empty";
  if (t.length > max) return `the document is ${t.length} characters, over ${max}`;
  const at = t.search(/^##\s+Levels\b/im);
  if (at < 0) return 'the document needs a "## Levels" section with a table (level, kind, what happens there)';
  const rest = t.slice(at).split("\n").slice(1);
  const end = rest.findIndex((l) => /^##\s/.test(l));
  const rows = (end < 0 ? rest : rest.slice(0, end)).filter((l) => /^\|/.test(l.trim()) && !/^\|[\s|:-]+\|?$/.test(l.trim()));
  if (rows.length < 2) return 'the "## Levels" table needs a header row and at least one level';
  return null;
}

export async function readFrame(kv: Kv, f: Frame): Promise<FrameDoc | null> {
  const v = (await kv.get(frameKey(f))) as FrameDoc | null;
  return v && typeof v.markdown === "string" ? v : null;
}

export async function readFrames(kv: Kv, cadence: Record<Frame, number>, now: number): Promise<FrameView[]> {
  return Promise.all(
    FRAMES.map(async (f) => {
      const [doc, req] = await Promise.all([readFrame(kv, f), kv.get(earlyKey(f)).catch(() => null) as Promise<EarlyRequest | null>]);
      const ageMin = doc ? Math.max(0, Math.round((now - dataAt(doc)) / 60_000)) : null;
      const early = req && typeof req.at === "string" && typeof req.id === "string" && (!doc || Date.parse(req.at) > dataAt(doc)) ? req : undefined;
      return { frame: f, label: FRAME_LABEL[f], doc, every: formatTimeframe(cadence[f]), ageMin, due: ageMin == null || ageMin >= cadence[f] || !!early, ...(early ? { early } : {}) };
    }),
  );
}

/** Overwrite one document. Throws InputError on a bad frame or document. */
/** `data_as_of`: a past time, for a text whose data is older than its writing. Its age counts from there. */
export function readAsOf(v: unknown, now: number): string | undefined {
  if (v == null) return undefined;
  const t = typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? Date.parse(v) : NaN;
  if (!Number.isFinite(t) || t > now) throw new InputError("data_as_of must be a past time, such as <YYYY-MM-DD>T09:00:00Z");
  return new Date(t).toISOString();
}
const dataAt = (d: FrameDoc) => Date.parse(d.asOf ?? d.at);

export async function writeFrame(kv: Kv, a: { data_as_of?: unknown; frame?: unknown; markdown?: unknown; reason?: unknown }, by: string, now: number): Promise<FrameDoc> {
  if (!isFrame(a.frame)) throw new InputError(`frame must be one of ${FRAMES.join(", ")}`);
  if (typeof a.markdown !== "string") throw new InputError("markdown is required: the full document");
  const length = a.markdown.trim().length;
  if (!length) throw new InputError("the document is empty");
  if (length > FRAME_MAX_CHARS) throw new InputError(`the document is ${length} characters, over ${FRAME_MAX_CHARS}`);
  const reason = typeof a.reason === "string" ? a.reason.trim().replace(/\s+/g, " ").slice(0, 300) : "";
  if (!reason) throw new InputError("reason is required: one line on what changed");
  const asOf = readAsOf(a.data_as_of, now);
  const doc: FrameDoc = { ...(asOf ? { asOf } : {}), frame: a.frame, markdown: a.markdown.trim() + "\n", reason, at: new Date(now).toISOString(), by: by.slice(0, 60) };
  await kv.set(frameKey(a.frame), doc);
  await kv.push(FRAME_HISTORY_KEY, { frame: doc.frame, reason: doc.reason, at: doc.at, by: doc.by, chars: doc.markdown.length }, FRAME_HISTORY_MAX);
  await bumpFrames(kv);
  return doc;
}

/** The first moment the views read differently with no write: a frame's ageMin reaching its cadence (due), the
 * Glassnode report passing SOURCE_STALE_MIN (stale). Rounding as readFrames/readSource round ageMin. Null: never by time. */
export function framesDeadline(frames: readonly FrameView[], cadence: Record<Frame, number>, source: SourceView, now: number): number | null {
  const times: number[] = [];
  for (const f of frames) if (f.doc && !f.due) times.push(dataAt(f.doc) + (cadence[f.frame] - 0.5) * 60_000);
  if (source.doc && !source.stale) times.push(Date.parse(source.doc.dataAsOf) + (SOURCE_STALE_MIN + 0.5) * 60_000);
  const next = times.filter((t) => Number.isFinite(t) && t > now);
  return next.length ? Math.min(...next) : null;
}

/** Both documents for a wake's snapshot, cut to fit. Stable between writes (no age), so the wake gate sees a change only
 * when a document was rewritten. */
export function framesText(v: readonly FrameView[], max = 1600): string {
  return v
    .map((x) => {
      const head = `${x.label}, rewrite every ${x.every}: ${x.doc ? `written ${x.doc.at.slice(0, 16)}Z (${x.doc.reason})` : "never written"}`;
      const body = x.doc ? x.doc.markdown.replace(/\s+/g, " ").trim() : "";
      return body ? `${head}\n${body.length > max ? body.slice(0, max - 1) + "…" : body}` : head;
    })
    .join("\n");
}

/** One wake key per frame per cadence window while it is due: an ignored rewrite asks again next window, not every poll. */
export function dueKeys(v: readonly FrameView[], cadence: Record<Frame, number>, now: number): Array<{ frame: Frame; key: string; reason: string }> {
  return v
    .filter((x) => x.due)
    .map((x) =>
      x.early
        ? { frame: x.frame, key: `thesis:${x.frame}:early:${x.early.id}`, reason: `${x.label} thesis: early rewrite asked (${x.early.reason})` }
        : {
            frame: x.frame,
            key: `thesis:${x.frame}:${Math.floor(now / (cadence[x.frame] * 60_000))}`,
            reason: `${x.label} thesis ${x.doc ? `${x.doc.asOf ? "data from" : "last written"} ${x.ageMin}m ago` : "never written"}: rewrite due (every ${x.every})`,
          },
    );
}

// ---- The Glassnode read (glassnode.ts): the one page in Notion, as the routine last sent it ----
//
// Two store keys. desk:frame:source:glassnode is what the page said, replaced only when it says something else; a new report
// asks for an early HTF rewrite and makes Bitcoin's HTF research due. desk:glassnode:look is the last try at opening it, so
// a page that can't be reached shows as old or missing and never fails a run.

export const SOURCE_KEY = "desk:frame:source:glassnode";
export const LOOK_KEY = "desk:glassnode:look";

export interface SourceDoc extends GlassnodePage {
  source: "glassnode";
  /** The page's last edit, as Notion gives it. */
  edited: string;
  /** When this report first came in. A correction to the same report keeps it. */
  at: string;
  by: string;
}
/** `why`: what went wrong, when it did; `since`: since when. */
interface Look { at: string; why?: string; since?: string }

export interface SourceView {
  source: "glassnode";
  doc: SourceDoc | null;
  /** Minutes since dataAsOf; null when never read. */
  ageMin: number | null;
  /** True when never read or the report is older than SOURCE_STALE_MIN. */
  stale: boolean;
  /** When the page was last opened or tried, and why it couldn't be read when it couldn't. */
  looked: string | null;
  unread: { why: string; since: string } | null;
}

export async function readSource(kv: Kv, now: number): Promise<SourceView> {
  const [v, l] = (await Promise.all([kv.get(SOURCE_KEY), kv.get(LOOK_KEY)]).catch(() => [null, null])) as [SourceDoc | null, Look | null];
  // `call`: a copy from before the page has none, and isn't read.
  const doc = v && typeof v.call === "string" && Array.isArray(v.levels) ? v : null;
  const ageMin = doc ? Math.max(0, Math.round((now - Date.parse(doc.dataAsOf)) / 60_000)) : null;
  return { source: "glassnode", doc, ageMin, stale: ageMin == null || ageMin > SOURCE_STALE_MIN, looked: l?.at ?? null, unread: l?.why ? { why: l.why, since: l.since ?? l.at } : null };
}

/** The page is opened again when nobody tried for LOOK_EVERY_MIN. A time ahead of the clock doesn't count. */
export const lookDue = (v: SourceView, now: number): boolean => !v.looked || Date.parse(v.looked) > now + 60_000 || now - Date.parse(v.looked) >= LOOK_EVERY_MIN * 60_000;

/** One answer on the page a try: `page` with `edited`, `seen` when its last edit is the stored one, or `failed` with why. */
export async function writeSource(kv: Kv, a: Record<string, unknown>, by: string, now: number, id: string | null = null): Promise<{ changed: boolean; new_report: boolean; week: string | null; skipped?: string[] }> {
  const was = await readSource(kv, now), at = new Date(now).toISOString();
  const said = ["page", "seen", "failed"].filter((k) => a[k] !== undefined);
  if (said.length !== 1) throw new InputError("send one of page (with edited), seen or failed");
  const look = async (why?: string) => {
    await kv.set(LOOK_KEY, { at, ...(why ? { why, since: was.unread?.since ?? at } : {}) } satisfies Look);
    if (why !== was.unread?.why) await bumpFrames(kv);
  };
  const same = { changed: false, new_report: false, week: was.doc?.week ?? null };
  if (said[0] === "failed") {
    // The page's id stays out of the store and of every text made from it.
    const raw = String(a.failed ?? "").trim().replace(/\s+/g, " "), dashed = id?.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
    const why = (id ? raw.replaceAll(id, "the page").replaceAll(dashed!, "the page") : raw).slice(0, 200);
    if (!why) throw new InputError("failed needs the reason, one line");
    await look(why);
    return same;
  }
  const t = Date.parse(String(a.seen ?? a.edited ?? ""));
  if (!Number.isFinite(t) || t > now + 60 * 60_000) throw new InputError(`${a.seen === undefined ? "edited" : "seen"} must be the page's last edit, page_last_edited_at as Notion gives it`);
  const edited = new Date(t).toISOString();
  if (a.seen !== undefined) {
    if (was.doc?.edited !== edited) throw new InputError("the stored copy is of another edit: send the page's text");
    await look();
    return same;
  }
  let p: GlassnodePage;
  try {
    p = parsePage(a.page, now);
    if (was.doc && p.dataAsOf < was.doc.dataAsOf) throw new InputError(`the store already holds a newer report (${was.doc.week}, ${was.doc.dataAsOf.slice(0, 10)})`);
  } catch (e) {
    await look(`the text didn't read: ${(e as Error).message}`.slice(0, 200));
    throw e;
  }
  const report = !was.doc || was.doc.week !== p.week || was.doc.dataAsOf !== p.dataAsOf;
  const doc: SourceDoc = { source: "glassnode", ...p, edited, at: report ? at : was.doc!.at, by: by.slice(0, 60) };
  const words = (d: SourceDoc | null) => d && JSON.stringify({ ...d, edited: 0, at: 0, by: 0 });
  const changed = words(doc) !== words(was.doc);
  await kv.set(SOURCE_KEY, changed ? doc : { ...was.doc!, edited });
  if (changed) await kv.push(FRAME_HISTORY_KEY, { frame: "glassnode", reason: report ? `${doc.week}: ${doc.title}` : `${doc.week}: a correction`, at, by: doc.by, chars: doc.read.length }, FRAME_HISTORY_MAX);
  if (report) await kv.set(earlyKey("htf"), { at, id: `glassnode:${doc.dataAsOf}`, reason: `new glassnode report, ${doc.week}` } satisfies EarlyRequest);
  if (changed) await bumpFrames(kv);
  await look();
  return { changed, new_report: report, week: doc.week, ...(p.skipped.length ? { skipped: p.skipped } : {}) };
}

const fmt = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });

/** The Glassnode read for a wake's snapshot: where it is from, the call, then the levels with the week each was last stated.
 * Stable between writes. */
export function sourceText(v: SourceView, max = 1200): string {
  const cant = v.unread ? ` The page couldn't be read since ${v.unread.since.slice(0, 16)}Z (${v.unread.why})${v.doc ? "; this is the last copy" : ""}.` : "";
  if (!v.doc) return `glassnode: missing, never read.${cant}`;
  const d = v.doc;
  const levels = d.levels.map((l) => `${l.label} ${fmt(l.price)}${l.hi ? `-${fmt(l.hi)}` : ""} (wk ${l.week})`).join("; ");
  const body = `levels: ${levels} | ${d.read.replace(/\s+/g, " ")}`;
  return `glassnode ${d.week} (${d.url}, dated ${d.dataAsOf.slice(0, 10)}${v.stale ? ", STALE: the next report is due" : ""}): ${d.call}${cant}\n${body.length > max ? body.slice(0, max - 1) + "…" : body}`;
}
