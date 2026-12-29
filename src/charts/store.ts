// What each chart's reader starts from and what it answered. The scan leaves its last read of every chart here; the
// routine asks which charts are due (GET /api/v1/timeframes), gives each due one to its own reader with that chart's
// packet and nothing of the others (GET /api/v1/timeframes/:tf), and stores what the reader found (PUT). A read is a
// dated note: its levels stand until the chart's next bar closes and are never an order. No exchange key is involved.
//
//   charts:latest        the last scan's settings, reads and ideas, by chart
//   charts:read:<tf>     the last read of one chart
import { z } from "zod";
import { InputError } from "../core/risk.ts";
import { chartOptions, type OptionsBoard } from "../options/read.ts";
import type { Kv } from "../journal/store.ts";
import type { Timeframe } from "../timeframe.ts";
import type { Idea, Report } from "../types.ts";
import { isDeskKind, listSignals, type QueuedSignal } from "../watch/queue.ts";
import { chartLine } from "./read.ts";
import { barOpen, BUILT_CHARTS, chartOf, chartsOn, nextBar, type Charts } from "./settings.ts";

export const LATEST_KEY = "charts:latest";
export const readKey = (tf: Timeframe) => `charts:read:${tf}`;
/** A read's size on the store, the same bound as a thesis document. How many ideas it holds is the reader's. */
export const READ_MAX_CHARS = 12_000;

type SlimIdea = Pick<Idea, "coin" | "side" | "setup" | "entry" | "stop" | "target" | "rr" | "score" | "thesis" | "invalidation"> & { rank: number; repeat: boolean; exit: "target" | "owner"; signal: string };
export type Latest = { at: string; settings: Charts; ideas: Partial<Record<Timeframe, SlimIdea[]>>; charts: Partial<Record<Timeframe, string[]>> };

/** The last scan, by chart. */
export async function writeLatest(kv: Kv, report: Report): Promise<void> {
  if (!report.charts) return;
  const { settings, reads } = report.charts;
  const out: Latest = { at: report.generatedAt, settings, ideas: {}, charts: {} };
  for (const tf of chartsOn(settings)) {
    out.ideas[tf] = report.ideas.filter((i) => chartOf(i) === tf).map((i) => ({ rank: i.rank ?? 0, coin: i.coin, side: i.side, setup: i.setup, entry: i.entry, stop: i.stop, target: i.target, exit: i.exit ?? "target", rr: i.rr, score: i.score, repeat: !!i.repeat, thesis: i.thesis, invalidation: i.invalidation, signal: i.signals.map((s) => s.text).join("; ") }));
    out.charts[tf] = tf === "1h" ? hourLines(report) : Object.entries(reads[tf] ?? {}).map(([coin, r]) => chartLine(coin, r));
  }
  await kv.set(LATEST_KEY, out);
}

const n1 = (x: number | null | undefined, unit = "") => (x == null ? "n/a" : `${x >= 0 ? "+" : ""}${x.toFixed(1)}${unit}`);
const px = (x: number | null | undefined) => (x == null ? "n/a" : String(Number(x.toPrecision(6))));
const hourLines = (r: Report): string[] =>
  Object.entries(r.features).map(([c, f]) => `${c} 1h price ${px(f.mark)}, 4 bars ${n1(f.ret4hPct, "%")} (${n1(f.ret4hZ, "σ")}), 24 bars ${n1(f.ret24hPct, "%")} (${n1(f.ret24hZ, "σ")}), ${f.range72h ? `72-bar range ${px(f.range72h.lo)} to ${px(f.range72h.hi)}, mid ${px(f.range72h.mid)} (${n1(f.rangeZ, "σ")})` : "no 72-bar range"}, funding ${n1(f.fundingApr, "% APR")} (${n1(f.fundingZ, "σ")}), OI 24 bars ${n1(f.oiChg24h == null ? null : f.oiChg24h * 100, "%")}`);

/** The chart a queue item belongs to: an idea's own, the one a swept or closed bar names, else the fastest chart on (a
 * move, a funding or a liquidation reading is an intraday event). Null for the desk's own events, which are the main
 * run's: orders, limits, theses, goals, server notes. */
export function itemChart(x: Pick<QueuedSignal, "id" | "kind" | "text">, on: readonly Timeframe[]): Timeframe | null {
  const fastest = on.at(-1) ?? null;
  if (isDeskKind(x.kind) && x.kind !== "idea" && x.kind !== "idea_below_bar") return null;
  // An idea's id ends in its chart (src/routine.ts scanItems), so its payload need not be fetched to place it.
  const named = isDeskKind(x.kind) ? chartOf({ tf: x.id.split("-").at(-1) }) : /^\S+ (15m|1h|4h|1d|1w) (?:bar swept|closed)\b/i.exec(x.text)?.[1]?.toLowerCase();
  return on.find((t) => t === named) ?? fastest;
}

const price = z.number().finite().positive();
const line = (max: number) => z.string().trim().min(1).max(max);
const IdeaRead = z.strictObject({
  coin: z.string().trim().regex(/^[A-Za-z0-9:]{1,20}$/),
  side: z.enum(["long", "short"]),
  setup: line(80),
  /** ready: it holds now. waiting: `condition` has to happen first. */
  state: z.enum(["ready", "waiting"]),
  condition: line(300),
  /** When what has to happen is one of this chart's bars closing over or under a level. Code then watches for it. */
  trigger: z.strictObject({ close: z.enum(["above", "below"]), level: price }).nullable().optional(),
  entry: price,
  stop: price,
  target: price.nullable().optional(),
  kills: line(300),
  why: line(600),
  /** The open narratives on the coin it comes from, by slug (docs/setups.md). */
  narratives: z.array(z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,79}$/)).optional(),
});
const ReadBody = z.strictObject({ note: line(600), ideas: z.array(IdeaRead), signals: z.array(line(200)).optional() });
export type ChartIdeaRead = z.infer<typeof IdeaRead>;
export type StoredRead = z.infer<typeof ReadBody> & { tf: Timeframe; at: string; by: string };

/** Checks and stores one chart's read, its ideas in the reader's order. Throws InputError naming the field. */
export async function writeRead(kv: Kv, tf: unknown, body: unknown, by: string, now: number): Promise<StoredRead> {
  const on = chartsOn((await latest(kv)).settings);
  const chart = on.find((t) => t === tf);
  if (!chart) throw new InputError(`timeframe must be one that is on: ${on.join(", ")}`);
  const r = ReadBody.safeParse(body);
  if (!r.success) throw new InputError(r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).slice(0, 4).join("; "));
  r.data.ideas.forEach((i, k) => {
    const s = i.side === "long" ? 1 : -1;
    if ((i.entry - i.stop) * s <= 0) throw new InputError(`ideas.${k}.stop: a ${i.side}'s stop goes ${s > 0 ? "under" : "over"} its entry`);
    if (i.target != null && (i.target - i.entry) * s <= 0) throw new InputError(`ideas.${k}.target: a ${i.side}'s target goes ${s > 0 ? "over" : "under"} its entry`);
  });
  if (JSON.stringify(r.data).length > READ_MAX_CHARS) throw new InputError(`the read is over ${READ_MAX_CHARS} characters`);
  const doc: StoredRead = { tf: chart, at: new Date(now).toISOString(), by: by.slice(0, 60), ...r.data };
  await kv.set(readKey(chart), doc);
  return doc;
}

/** One chart's settings as of the last scan. */
export const settingsOf = async (kv: Kv, tf: Timeframe) => (await latest(kv)).settings[tf]!;

async function latest(kv: Kv): Promise<Latest> {
  const v = (await kv.get(LATEST_KEY)) as Latest | null;
  return v?.settings ? v : { at: "", settings: BUILT_CHARTS, ideas: {}, charts: {} };
}

export type ChartView = {
  tf: Timeframe;
  /** Something on this chart since its last read: its reader runs. */
  due: boolean;
  why: string[];
  bar: { closedAt: string; nextAt: string };
  /** The unreviewed queue items on this chart. */
  items: string[];
  /** Ideas the last scan has on it. */
  ideas: number;
  /** The last read; `standing` until a bar closes after it. */
  read: (StoredRead & { standing: boolean }) | null;
};

async function views(kv: Kv, now: number) {
  const [last, queue] = await Promise.all([latest(kv), listSignals(kv, { unreviewed: true, brief: true, limit: 500 })]);
  const on = chartsOn(last.settings);
  const items = queue.items.map((x) => ({ x, tf: itemChart(x, on) }));
  const list = await Promise.all(on.map(async (tf): Promise<ChartView> => {
    const read = (await kv.get(readKey(tf))) as StoredRead | null;
    const since = read ? Date.parse(read.at) : -Infinity;
    const closed = barOpen(tf, now);
    const mine = items.filter((i) => i.tf === tf).map((i) => i.x);
    const set = last.settings[tf]!;
    const why: string[] = [];
    if (!read) why.push("never read");
    else if (set.readOn.includes("bar") && closed > since) why.push("a bar closed since the last read");
    // An item left unacked was already in front of the last reader: only one queued since is new.
    if (set.readOn.includes("event") && mine.some((x) => Date.parse(x.ts) > since)) why.push("a signal on this chart");
    return { tf, due: why.length > 0, why, bar: { closedAt: new Date(closed).toISOString(), nextAt: new Date(nextBar(tf, now)).toISOString() }, items: mine.map((x) => x.id), ideas: last.ideas[tf]?.length ?? 0, read: read ? { ...read, standing: closed <= since } : null };
  }));
  return { last, items, list };
}

/** Every chart that is on, slowest first, with whether its reader should run and what stands from its last read. */
export async function readCharts(kv: Kv, now: number): Promise<{ scannedAt: string | null; timeframes: ChartView[] }> {
  const { last, list } = await views(kv, now);
  return { scannedAt: last.at || null, timeframes: list };
}

/** One chart's packet for its reader: this chart's settings, prices, ideas, signals and last read. */
export async function chartPacket(kv: Kv, tf: unknown, now: number, options?: () => Promise<OptionsBoard>) {
  const { last, items, list } = await views(kv, now);
  const view = list.find((v) => v.tf === tf);
  if (!view) throw new InputError(`timeframe must be one that is on: ${list.map((v) => v.tf).join(", ")}`);
  // The coins this chart shows, on the expiries inside its own reach (src/options/read.ts). A board that fails is its gaps.
  const lines = last.charts[view.tf] ?? [];
  const opts = options ? chartOptions(await options(), view.tf, lines.map((l) => l.split(" ")[0]!)) : null;
  const event = (x: Pick<QueuedSignal, "id" | "ts" | "severity" | "coin" | "kind" | "text"> & { rang?: string }) => ({ id: x.id, at: x.ts, severity: x.severity, coin: x.coin, kind: x.kind, text: x.text, ...(x.rang ? { rang: x.rang } : {}) });
  return { ...view, settings: last.settings[view.tf]!, scannedAt: last.at || null, charts: lines, options: opts, ideas: last.ideas[view.tf] ?? [], items: items.filter((i) => i.tf === view.tf).map((i) => event(i.x)) };
}
