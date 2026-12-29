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
// FRAME_HISTORY_MAX revisions of both, newest first), desk:frames:ver (a counter bumped after every document, source
// block or early-rewrite write, so the page's poll of GET /api/frames asks one small number and answers 304 when it
// did not move).
import type { Kv } from "../journal/store.ts";
import { InputError } from "../core/risk.ts";
import { formatTimeframe, parseTimeframe } from "../timeframe.ts";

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

/** The first moment the views read differently with no write: a frame's ageMin reaching its cadence (due), a source
 * block's data passing SOURCE_STALE_MIN (stale). Rounding as readFrames/readSource round ageMin. Null: never by time. */
export function framesDeadline(frames: readonly FrameView[], cadence: Record<Frame, number>, sources: readonly SourceView[], now: number): number | null {
  const times: number[] = [];
  for (const f of frames) if (f.doc && !f.due) times.push(dataAt(f.doc) + (cadence[f.frame] - 0.5) * 60_000);
  for (const s of sources) if (s.doc && !s.stale) times.push(Date.parse(s.doc.dataAsOf) + (SOURCE_STALE_MIN + 0.5) * 60_000);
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

// ---- Source blocks: dated, sourced reads that feed the frames ----
//
// A source block is one outside report the frames are written from, kept with its provenance so every level and flow in
// it traces back to the report it came from. The first is Glassnode's weekly on-chain report ("The Week On-chain"): the
// routine that reads the email PUTs it to /api/v1/frames/glassnode, the desk carries it in every wake's snapshot under the
// two documents, and a new week asks for an early HTF rewrite so the 1d and 4h picture is rebuilt on it. Code decides
// whether it is valid and whether it is stale; the model only reads it.
//
// Store key: desk:frame:source:glassnode (the latest week only). Each write is also logged on desk:frame:history.

export const SOURCES = ["glassnode"] as const;
export type Source = (typeof SOURCES)[number];
export const sourceKey = (s: Source) => `desk:frame:source:${s}`;
/** A weekly report older than this, by its data date, is marked stale in the snapshot: the next week is due. */
export const SOURCE_STALE_MIN = 8 * 24 * 60;
/** Glassnode publishes the report on its research site and its insights newsletter. */
const GLASSNODE_HOSTS = ["research.glassnode.com", "insights.glassnode.com"];
const READS = ["full", "condensed", "teaser"] as const;
const STANCES = ["bullish", "neutral", "bearish"] as const;
const LEVEL_KINDS = ["support", "resistance", "cost basis", "liquidity", "range", "invalidation"] as const;
const SOURCE_MAX_LEVELS = 12;
const SOURCE_MAX_FLOWS = 12;

export interface SourceLevel {
  label: string;
  /** The price, or the low of a zone. */
  price: number;
  /** The high of a zone, when it is one. */
  hi?: number;
  kind: (typeof LEVEL_KINDS)[number];
}

export interface SourceDoc {
  source: Source;
  /** The report's week, as it names itself ("Week 49, 2026"). */
  week: string;
  title: string;
  /** The report page it was read from (https, on a Glassnode host). */
  url: string;
  /** The email's message id, so a watch can skip a report already written. */
  messageId?: string;
  /** When the email arrived, and the time its data is as of (ISO). */
  emailAt: string;
  dataAsOf: string;
  /** How much of the report was read: the whole page, a condensed read of it, or the email's teaser only. */
  read: (typeof READS)[number];
  stance: (typeof STANCES)[number];
  levels: SourceLevel[];
  /** Flow reads, each a label and the value as the report gives it ("exchange net flow": "+67K BTC in"). */
  flows: Array<{ label: string; value: string }>;
  /** Two or three lines in the writer's own words. */
  summary: string;
  at: string;
  by: string;
}

export interface SourceView {
  source: Source;
  doc: SourceDoc | null;
  /** Minutes since dataAsOf; null when never written. */
  ageMin: number | null;
  /** True when never written or the data is older than SOURCE_STALE_MIN. */
  stale: boolean;
}

export function isSource(x: unknown): x is Source {
  return typeof x === "string" && (SOURCES as readonly string[]).includes(x);
}

const line = (x: unknown, max: number) => (typeof x === "string" ? x.trim().replace(/\s+/g, " ").slice(0, max) : "");
const iso = (x: unknown) => (typeof x === "string" && Number.isFinite(Date.parse(x)) ? new Date(Date.parse(x)).toISOString() : null);

/** Check and normalise a source block. Throws InputError naming the first problem. */
export function checkSource(a: Record<string, unknown>, by: string, now: number): SourceDoc {
  if (!isSource(a.source)) throw new InputError(`source must be one of ${SOURCES.join(", ")}`);
  const week = line(a.week, 40);
  const title = line(a.title, 200);
  if (!week) throw new InputError('week is required: the report\'s own week ("Week 49, 2026")');
  if (!title) throw new InputError("title is required: the report's title");
  let url: URL;
  try {
    url = new URL(String(a.url ?? ""));
  } catch {
    throw new InputError("url is required: the report page it was read from");
  }
  if (url.protocol !== "https:" || !GLASSNODE_HOSTS.includes(url.hostname)) throw new InputError(`url must be an https page on ${GLASSNODE_HOSTS.join(" or ")}`);
  const emailAt = iso(a.emailAt);
  const dataAsOf = iso(a.dataAsOf);
  if (!emailAt) throw new InputError("emailAt is required: when the email arrived (ISO)");
  if (!dataAsOf) throw new InputError("dataAsOf is required: the time the report's data is as of (ISO)");
  if (Date.parse(dataAsOf) > now + 60 * 60_000 || Date.parse(emailAt) > now + 60 * 60_000) throw new InputError("emailAt and dataAsOf cannot be in the future");
  if (!(READS as readonly unknown[]).includes(a.read)) throw new InputError(`read must be one of ${READS.join(", ")}`);
  if (!(STANCES as readonly unknown[]).includes(a.stance)) throw new InputError(`stance must be one of ${STANCES.join(", ")}`);
  if (!Array.isArray(a.levels) || !a.levels.length) throw new InputError("levels is required: at least one level the report names, each {label, price, kind}");
  if (a.levels.length > SOURCE_MAX_LEVELS) throw new InputError(`at most ${SOURCE_MAX_LEVELS} levels`);
  const levels = a.levels.map((l, i): SourceLevel => {
    const o = (l ?? {}) as Record<string, unknown>;
    const label = line(o.label, 80);
    const price = Number(o.price);
    const hi = o.hi == null ? undefined : Number(o.hi);
    if (!label) throw new InputError(`levels[${i}] needs a label`);
    if (!Number.isFinite(price) || price <= 0) throw new InputError(`levels[${i}] needs a price above 0`);
    if (hi !== undefined && (!Number.isFinite(hi) || hi <= price)) throw new InputError(`levels[${i}].hi must be above its price`);
    if (!(LEVEL_KINDS as readonly unknown[]).includes(o.kind)) throw new InputError(`levels[${i}].kind must be one of ${LEVEL_KINDS.join(", ")}`);
    return { label, price, ...(hi !== undefined ? { hi } : {}), kind: o.kind as SourceLevel["kind"] };
  });
  const rawFlows = a.flows ?? [];
  if (!Array.isArray(rawFlows) || rawFlows.length > SOURCE_MAX_FLOWS) throw new InputError(`flows must be a list of at most ${SOURCE_MAX_FLOWS} {label, value}`);
  const flows = rawFlows.map((f, i) => {
    const o = (f ?? {}) as Record<string, unknown>;
    const label = line(o.label, 80);
    const value = line(o.value, 120);
    if (!label || !value) throw new InputError(`flows[${i}] needs a label and a value`);
    return { label, value };
  });
  const summary = line(a.summary, 600);
  if (!summary) throw new InputError("summary is required: two or three lines on what the report says");
  const messageId = line(a.messageId, 100) || undefined;
  return { source: a.source, week, title, url: url.toString(), ...(messageId ? { messageId } : {}), emailAt, dataAsOf, read: a.read as SourceDoc["read"], stance: a.stance as SourceDoc["stance"], levels, flows, summary, at: new Date(now).toISOString(), by: by.slice(0, 60) };
}

export async function readSource(kv: Kv, s: Source, now: number): Promise<SourceView> {
  const v = (await kv.get(sourceKey(s)).catch(() => null)) as SourceDoc | null;
  const doc = v && typeof v.dataAsOf === "string" && Array.isArray(v.levels) ? v : null;
  const ageMin = doc ? Math.max(0, Math.round((now - Date.parse(doc.dataAsOf)) / 60_000)) : null;
  return { source: s, doc, ageMin, stale: ageMin == null || ageMin > SOURCE_STALE_MIN };
}

export async function readSources(kv: Kv, now: number): Promise<SourceView[]> {
  return Promise.all(SOURCES.map((s) => readSource(kv, s, now)));
}

/** Store a source block. A new report (a week or data date the store does not have yet) asks for an early HTF rewrite. */
export async function writeSource(kv: Kv, a: Record<string, unknown>, by: string, now: number): Promise<SourceDoc & { earlyHtf: boolean }> {
  const doc = checkSource(a, by, now);
  const prev = (await readSource(kv, doc.source, now)).doc;
  if (prev && Date.parse(doc.dataAsOf) < Date.parse(prev.dataAsOf)) throw new InputError(`the store already holds a newer report (${prev.week}, data as of ${prev.dataAsOf})`);
  const isNew = !prev || prev.week !== doc.week || prev.dataAsOf !== doc.dataAsOf;
  await kv.set(sourceKey(doc.source), doc);
  await kv.push(FRAME_HISTORY_KEY, { frame: doc.source, reason: `${doc.week}: ${doc.read} read, ${doc.stance}`, at: doc.at, by: doc.by, chars: doc.summary.length }, FRAME_HISTORY_MAX);
  if (isNew) await kv.set(earlyKey("htf"), { at: doc.at, id: `${doc.source}:${doc.dataAsOf}`, reason: `new ${doc.source} report, ${doc.week}` } satisfies EarlyRequest);
  await bumpFrames(kv);
  return { ...doc, earlyHtf: isNew };
}

const fmt = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 0 });

/** The source blocks for a wake's snapshot: provenance first, then stance, levels and flows. Stable between writes. */
export function sourcesText(v: readonly SourceView[], max = 900): string {
  return v
    .map((x) => {
      if (!x.doc) return `${x.source}: no report written`;
      const d = x.doc;
      const head = `${x.source} ${d.week} (${d.read} read of ${d.url}, data as of ${d.dataAsOf.slice(0, 16)}Z${x.stale ? ", STALE: the next week is due" : ""}): ${d.stance}`;
      const levels = d.levels.map((l) => `${l.label} ${fmt(l.price)}${l.hi ? `-${fmt(l.hi)}` : ""} (${l.kind})`).join("; ");
      const flows = d.flows.map((f) => `${f.label} ${f.value}`).join("; ");
      const body = [`levels: ${levels}`, flows && `flows: ${flows}`, d.summary].filter(Boolean).join(" | ");
      return `${head}\n${body.length > max ? body.slice(0, max - 1) + "…" : body}`;
    })
    .join("\n");
}
