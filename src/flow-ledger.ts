// The flow-event ledger: every climax the scan reads, up or down (src/flow-events.ts), whether or not it made the
// run's top ideas, logged with its calendar context (src/flow-calendar.ts) and the open narratives on its coin, then
// scored once its 72h hold is over on Hyperliquid's hourly bars. Narratives have only been tracked as data since late
// November 2026, too short to replay, so this is how they get tested: on real outcomes, going forward.
//
// One entry per coin and setup per 72h hold. Kept in the desk's store under LEDGER_KEY, newest first, at most LEDGER_MAX
// entries. It informs; nothing reads it to trade.
import type { CalendarContext } from "./flow-calendar.ts";
import { forCoin } from "./flow-calendar.ts";
import { HOLD } from "./flow-events.ts";
import type { Kv } from "./journal/store.ts";
import { flowEventIdeas } from "./setups.ts";
import type { Bar, Idea, Report } from "./types.ts";

const H = 3_600_000;
export const LEDGER_KEY = "ledger:flow-events";
export const LEDGER_MAX = 300;
/** The hold, in hours, from HOLD ("72h"). */
export const HOLD_HOURS = Number(HOLD.replace("h", ""));

export type LedgerEntry = {
  id: string;
  coin: string;
  setup: Idea["setup"];
  tf: string;
  side: Idea["side"];
  at: string;
  entry: number;
  stop: number;
  target: number;
  signal: string;
  calendar: string;
  /** The open narratives on the coin when it fired: alignment with its side and each one's title and odds. */
  narratives: { alignment: string; note: string } | null;
  /** Whether it made the run's ideas, the watch, or neither (read from features only). */
  shown: "idea" | "watch" | "no";
  outcome?: { ret: number; mfe: number; mae: number; exit: "stop" | "target" | "hold"; scoredAt: string };
};

/** Read the ledger; anything that is not a list reads as empty. Throws when the store cannot be read, so a failed read is
 * never written back as an empty ledger. */
export async function readLedger(kv: Kv): Promise<LedgerEntry[]> {
  const raw = await kv.get(LEDGER_KEY);
  return Array.isArray(raw) ? (raw as LedgerEntry[]) : [];
}

/** New entries from this run's features: every coin with a flow event, deduped against the last hold. */
export function newEntries(report: Report, ledger: LedgerEntry[], now: number, ctx: CalendarContext): LedgerEntry[] {
  const out: LedgerEntry[] = [];
  const shownOf = (coin: string, setup: string): LedgerEntry["shown"] =>
    report.ideas.some((i) => i.coin === coin && i.setup === setup) ? "idea" : report.watch.some((i) => i.coin === coin && i.setup === setup) ? "watch" : "no";
  for (const [coin, f] of Object.entries(report.features)) {
    if (!f.flowEvents?.climax) continue;
    for (const idea of flowEventIdeas(coin, f, report.signals[coin] ?? [])) {
      const recent = ledger.some((e) => e.coin === coin && e.setup === idea.setup && now - Date.parse(e.at) < HOLD_HOURS * H);
      if (recent) continue;
      const shown = report.ideas.find((i) => i.coin === coin && i.setup === idea.setup) ?? report.watch.find((i) => i.coin === coin && i.setup === idea.setup);
      out.push({
        id: `${coin}-${idea.setup}-${new Date(now).toISOString()}`,
        coin, setup: idea.setup, tf: idea.tf ?? "", side: idea.side, at: new Date(now).toISOString(),
        entry: idea.entry, stop: idea.stop, target: idea.target,
        signal: idea.signals[0]?.text ?? "",
        calendar: forCoin(ctx, coin).line,
        narratives: shown?.narratives ? { alignment: shown.narratives.alignment, note: shown.narratives.note } : null,
        shown: shownOf(coin, idea.setup),
      });
    }
  }
  return out;
}

/** Score one entry on hourly bars from its time: stop or target, whichever an hour touches first (both in one hour
 * counts as the stop), else the close at the end of the hold. Null when the bars do not cover the hold yet. */
export function scoreEntry(e: LedgerEntry, bars: Bar[], now: number): LedgerEntry["outcome"] | null {
  const t0 = Date.parse(e.at);
  const end = t0 + HOLD_HOURS * H;
  if (now < end) return null;
  const hold = bars.filter((b) => b.t >= Math.floor(t0 / H) * H && b.t < end);
  if (hold.length < HOLD_HOURS * 0.9) return null;
  const long = e.side === "long";
  let mfe = 0, mae = 0;
  for (const b of hold) {
    const fav = long ? b.h / e.entry - 1 : 1 - b.l / e.entry;
    const adv = long ? b.l / e.entry - 1 : 1 - b.h / e.entry;
    mfe = Math.max(mfe, fav);
    mae = Math.min(mae, adv);
    const hitStop = long ? b.l <= e.stop : b.h >= e.stop;
    const hitTarget = long ? b.h >= e.target : b.l <= e.target;
    if (hitStop) return { ret: (long ? 1 : -1) * (e.stop / e.entry - 1), mfe, mae, exit: "stop", scoredAt: new Date(now).toISOString() };
    if (hitTarget) return { ret: (long ? 1 : -1) * (e.target / e.entry - 1), mfe, mae, exit: "target", scoredAt: new Date(now).toISOString() };
  }
  const last = hold.at(-1)!.c;
  return { ret: (long ? 1 : -1) * (last / e.entry - 1), mfe, mae, exit: "hold", scoredAt: new Date(now).toISOString() };
}

export type LedgerDeps = { kv: Kv; report: Report; now: number; ctx: CalendarContext; bars: (coin: string, hours: number) => Promise<Bar[]> };

/** Log this run's flow events and score the holds that ended. Returns a line for the run's log, or null. */
export async function updateLedger(d: LedgerDeps): Promise<string | null> {
  const ledger = await readLedger(d.kv);
  const added = newEntries(d.report, ledger, d.now, d.ctx);
  let scored = 0;
  for (const e of ledger) {
    if (e.outcome) continue;
    const hours = Math.ceil((d.now - Date.parse(e.at)) / H) + 2;
    if (hours < HOLD_HOURS) continue;
    const o = scoreEntry(e, await d.bars(e.coin, hours).catch(() => []), d.now);
    if (o) { e.outcome = o; scored++; }
  }
  if (!added.length && !scored) return null;
  await d.kv.set(LEDGER_KEY, [...added, ...ledger].slice(0, LEDGER_MAX));
  return `${added.length} logged${added.length ? ` (${added.map((e) => `${e.coin} ${e.setup}`).join(", ")})` : ""}, ${scored} scored`;
}
