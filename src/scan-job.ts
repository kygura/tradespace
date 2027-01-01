// One scheduled scan on the desk's server (GET /api/cron/scan, run by Vercel's schedule): the same run the CLI makes
// with --publish --routine, with the scan's state in the desk's store instead of state/state.json. What the owner
// should hear (fresh ideas, a state the store refused) goes to the signal queue in the same store (src/routine.ts,
// scanItems); the watch wakes the routine with it.
//
// The scan reports ideas and places no order: every entry goes through the execution engine (src/engine/run.ts), from
// the desk, the routine or the agent API.
import { boardKeeper } from "./cycle/board.ts";
import { loadCharts } from "./charts/load.ts";
import { chartOf, chartsOn } from "./charts/settings.ts";
import { writeLatest } from "./charts/store.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import { publishReport } from "./feed.ts";
import { calendarContext, etfFlows, forCoin } from "./flow-calendar.ts";
import { updateLedger } from "./flow-ledger.ts";
import { hlCandles } from "./sources/hyperliquid.ts";
import type { Fetch } from "./http.ts";
import type { Kv } from "./journal/store.ts";
import { loadNarratives } from "./narratives-load.ts";
import { routineConfigFromEnv, scanItems } from "./routine.ts";
import { emptyState, scan, type State } from "./scan.ts";
import { bridgeIdeaNarratives } from "./thesis/bridge.ts";
import { ThesisStore } from "./thesis/store.ts";
import type { Report } from "./types.ts";
import { appendItems, deskItem, type QueuedSignal } from "./watch/queue.ts";
import { createCexFeedReader } from "./watch/cexfeed.ts";

type Env = Record<string, string | undefined>;

export const STATE_KEY = "scan:state";
/** Not "scan:lock": that key still holds the old lock's leftover `null` (set, never deleted), which would refuse every set-if-absent. */
export const LOCK_KEY = "scan:run-lock";
/** The lock expires in the store after this long, so a run that died (Vercel stops the function at 300 s) frees the next slot. */
export const LOCK_STALE_MS = 6 * 60_000;
/** A run still going this long after it took the lock renews it, so an expired lock means its run is over. */
const LOCK_RENEW_MS = LOCK_STALE_MS - 60_000;

export type ScanJobDeps = {
  env: Env;
  kv: Kv;
  fetch?: Fetch;
  now?: number;
  /** Stand-ins for tests. */
  scanFn?: typeof scan;
  narrativesFn?: typeof loadNarratives;
  /** Skip the ETF flow fetch (tests). */
  noEtf?: boolean;
};

export type ScanJobResult = { status: "done"; report: Report; log: string[] } | { status: "busy"; startedAt: string };

export async function runScanJob(deps: ScanJobDeps): Promise<ScanJobResult> {
  const { env, kv } = deps;
  const f = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now();
  // Set-if-absent in one store call: of two deliveries of the same slot, exactly one gets the lock.
  const mine = { startedAt: now, id: crypto.randomUUID() };
  if (!(await kv.setNx(LOCK_KEY, mine, LOCK_STALE_MS))) {
    const held = (await kv.get(LOCK_KEY).catch(() => null)) as { startedAt?: number } | null;
    return { status: "busy", startedAt: new Date(held?.startedAt ?? now).toISOString() };
  }
  const renew = setInterval(() => void kv.renewIf(LOCK_KEY, mine, LOCK_STALE_MS).catch(() => {}), LOCK_RENEW_MS);
  try {
    // A read that fails ends the run: an empty state would be saved over the real one.
    const raw = (await kv.get(STATE_KEY)) as Partial<State> | null;
    const state: State = { ...emptyState(), ...(raw ?? {}) };
    const cycle = env.CYCLE?.trim().toLowerCase() !== "off";
    const narratives = await (deps.narrativesFn ?? loadNarratives)(env, f).catch((e) => ({ list: [], note: `failed (${e instanceof Error ? e.message : String(e)})` }));
    // Which charts are read and what each looks for (radar/timeframes.json).
    const charts = await loadCharts(env, f);
    // Binance and Bybit refuse Vercel's US address: the coins perps-relay does not serve read the Fly feed (read only).
    const run = await (deps.scanFn ?? scan)({ config: { ...DEFAULT_CONFIG, charts: charts.charts }, state, cycle, env, fetch: f, now, narratives, cexFeed: createCexFeedReader(kv, env), keepCycle: boardKeeper(kv, f, env) });
    const report = run.report;
    const per = chartsOn(charts.charts).map((tf) => `${tf} ${report.ideas.filter((i) => chartOf(i) === tf).length}`).join(", ");
    const log: string[] = [`scan: ${report.ideas.length} idea(s) (${per}), ${report.watch.length} on watch`, `charts: ${charts.note}`];
    // Scheduled flows as context on every idea (src/flow-calendar.ts); it changes nothing else about them.
    const calendar = calendarContext(now, deps.noEtf ? [] : await etfFlows(f).catch(() => []));
    for (const i of [...report.ideas, ...report.watch]) i.calendar = forCoin(calendar, i.coin).line;

    const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
    /** One reporting step. A step that throws is logged and the next ones still run; null logs nothing. */
    const step = async (name: string, fn: () => Promise<string | null>) => {
      try {
        const out = await fn();
        if (out != null) log.push(`${name}: ${out}`);
        return true;
      } catch (e) {
        log.push(`${name}: FAILED (${why(e)})`);
        return false;
      }
    };

    // Nothing below may stop the rest: each step is caught on its own, and the queue write (the run's ideas) goes first,
    // ahead of the store and the feed.
    const at = new Date(now).toISOString();
    // Stamped when they reach the queue (wall clock), not when the run started: see appendItems.
    const enqueue = (make: () => QueuedSignal[]) => step("queue", async () => {
      const items = make();
      const n = await appendItems(kv, items, new Date(Math.max(now, Date.now())).toISOString());
      const by = (sev: string) => items.filter((x) => x.severity === sev).length;
      return items.length ? `${n} new of ${items.length} (${by("high")} high, ${by("medium")} medium, ${by("low")} low)` : "nothing to queue";
    });
    await enqueue(() => scanItems(report, routineConfigFromEnv(env)));
    const saved = await step("state", async () => (await kv.set(STATE_KEY, run.state), null));
    // What each chart's reader starts from (GET /api/v1/timeframes).
    await step("timeframes", async () => (await writeLatest(kv, report), null));
    await step("feed", () => publishReport(report, kv, "server variables"));
    if (!saved) await enqueue(() => [unsavedItem(at)]);
    // Every climax the scan read, logged with its calendar and narratives and scored after its hold.
    await step("flow ledger", () => updateLedger({ kv, report, now, ctx: calendar, bars: (coin, hours) => hlCandles(coin, "1h", hours, f, now) }));
    // Narratives the scan tagged on an idea attach to the coin's open thesis (src/thesis/bridge.ts); never opens one.
    await step("theses", async () => {
      const n = await bridgeIdeaNarratives({ store: new ThesisStore(kv), now: () => new Date(now), log: (m) => log.push(`theses: ${m}`) }, report.ideas, new Date(now).toISOString());
      return n ? `${n} narrative row(s) attached` : null;
    });
    return { status: "done", report, log };
  } finally {
    clearInterval(renew);
    // Only our own lock: a run that outlived the expiry must not free the lock of the run that took over.
    const held = (await kv.get(LOCK_KEY).catch(() => null)) as { id?: string } | null;
    if (held?.id === mine.id) await kv.del(LOCK_KEY).catch(() => {});
  }
}

/** The store refused the scan's state: the next run can repeat this run's alerts. */
export function unsavedItem(at: string): QueuedSignal {
  return deskItem({ kind: "scan_unsaved", severity: "medium", coin: "", at, text: "Scan state not saved: the store refused this run's state, so the next run can repeat this run's alerts.", detail: null });
}
