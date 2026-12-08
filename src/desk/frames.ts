// The desk's two thesis documents, like propr-desk's THESIS.md but split by timeframe: HTF (the 1d and 4h picture: the
// bias for the week, the key levels, what would flip it) and LTF (the 1h and 15m picture: today's plan, the levels in
// reach, the setups being worked). Each is the full markdown, overwritten on every update, with a "## Levels" table.
//
// The desk calls no model in routine mode, so the "tradespace events" routine writes them through the agent API
// (PUT /api/v1/frames/:frame). The desk reads them into every wake's snapshot and asks for a rewrite when one is due:
// HTF every DESK_HTF_EVERY (default 4h), LTF every DESK_LTF_EVERY (default 1h), written as timeframes. The web app shows
// both on Today. No Propr or exchange key is involved: they keep updating whatever firm keys are set.
//
// Store keys (Upstash): desk:frame:htf and desk:frame:ltf (the current document), desk:frame:history (the last
// FRAME_HISTORY_MAX revisions of both, newest first).
import type { Kv } from "../journal/store.ts";
import { InputError } from "../core/risk.ts";
import { formatTimeframe, parseTimeframe } from "../timeframe.ts";

type Env = Record<string, string | undefined>;

export const FRAMES = ["htf", "ltf"] as const;
export type Frame = (typeof FRAMES)[number];
export const FRAME_MAX_CHARS = 8000;
export const FRAME_HISTORY_KEY = "desk:frame:history";
export const FRAME_HISTORY_MAX = 60;
export const frameKey = (f: Frame) => `desk:frame:${f}`;
/** An early-rewrite request for a frame: newer than the document, it makes the frame due now (the on-chain listener's
 * strong alert against the LTF bias, src/onchain/store.ts). */
export const earlyKey = (f: Frame) => `desk:frame:${f}:early`;
export type EarlyRequest = { at: string; id: string; reason: string };

export const FRAME_LABEL: Record<Frame, string> = { htf: "HTF (1d / 4h)", ltf: "LTF (1h / 15m)" };

/** The default rewrite cadence, as timeframes. */
export const FRAME_EVERY_DEFAULT: Record<Frame, string> = { htf: "4h", ltf: "1h" };

export interface FrameDoc {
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
  /** Minutes since the last write; null when never written. */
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

/** A thesis document must say its levels: a "## Levels" section with at least one table row. */
export function checkMarkdown(md: string): string | null {
  const t = md.trim();
  if (!t) return "the document is empty";
  if (t.length > FRAME_MAX_CHARS) return `the document is ${t.length} characters, over ${FRAME_MAX_CHARS}`;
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
      const ageMin = doc ? Math.max(0, Math.round((now - Date.parse(doc.at)) / 60_000)) : null;
      const early = req && typeof req.at === "string" && typeof req.id === "string" && (!doc || Date.parse(req.at) > Date.parse(doc.at)) ? req : undefined;
      return { frame: f, label: FRAME_LABEL[f], doc, every: formatTimeframe(cadence[f]), ageMin, due: ageMin == null || ageMin >= cadence[f] || !!early, ...(early ? { early } : {}) };
    }),
  );
}

/** Overwrite one document. Throws InputError on a bad frame or document. */
export async function writeFrame(kv: Kv, a: { frame?: unknown; markdown?: unknown; reason?: unknown }, by: string, now: number): Promise<FrameDoc> {
  if (!isFrame(a.frame)) throw new InputError(`frame must be one of ${FRAMES.join(", ")}`);
  if (typeof a.markdown !== "string") throw new InputError("markdown is required: the full document");
  const bad = checkMarkdown(a.markdown);
  if (bad) throw new InputError(bad);
  const reason = typeof a.reason === "string" ? a.reason.trim().replace(/\s+/g, " ").slice(0, 300) : "";
  if (!reason) throw new InputError("reason is required: one line on what changed");
  const doc: FrameDoc = { frame: a.frame, markdown: a.markdown.trim() + "\n", reason, at: new Date(now).toISOString(), by: by.slice(0, 60) };
  await kv.set(frameKey(a.frame), doc);
  await kv.push(FRAME_HISTORY_KEY, { frame: doc.frame, reason: doc.reason, at: doc.at, by: doc.by, chars: doc.markdown.length }, FRAME_HISTORY_MAX);
  return doc;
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
            reason: `${x.label} thesis ${x.doc ? `last written ${x.ageMin}m ago` : "never written"}: rewrite due (every ${x.every})`,
          },
    );
}
