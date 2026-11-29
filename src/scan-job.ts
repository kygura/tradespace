// One scheduled scan on the desk's server (GET /api/cron/scan, run by Vercel's schedule): the same run the CLI makes
// with --notify --publish --routine, with the scan's state in the desk's store instead of state/state.json.
//
// The Propr executor runs only when CRON_EXECUTE=true, and then by its own rules (a dry run unless PROPR_LIVE=true and
// the key and account are set). Without CRON_EXECUTE the desk's server places no order.
// It does not run when the desk's saved settings cannot be read (src/feed.ts, executorSettings): the run says so in its
// log and a push, and the scan and its alerts go ahead.
import { DEFAULT_CONFIG } from "./config.ts";
import { alertText } from "./format.ts";
import { proposer } from "./exec/approvals.ts";
import { executionAlert } from "./exec/format.ts";
import { runExecutor } from "./exec/execute.ts";
import { executorSettings, publishReport } from "./feed.ts";
import type { Fetch } from "./http.ts";
import type { Kv } from "./journal/store.ts";
import { loadNarratives } from "./narratives-load.ts";
import { notify } from "./notify.ts";
import { fireRoutine, routineCovered } from "./routine.ts";
import { emptyState, scan, type State } from "./scan.ts";
import { bridgeIdeaNarratives } from "./thesis/bridge.ts";
import { ThesisStore } from "./thesis/store.ts";
import type { Idea, Report } from "./types.ts";

type Env = Record<string, string | undefined>;

export const STATE_KEY = "scan:state";
/** Not "scan:lock": that key still holds the old lock's leftover `null` (set, never deleted), which would refuse every set-if-absent. */
export const LOCK_KEY = "scan:run-lock";
/** The lock expires in the store after this long, so a run that died (Vercel stops the function at 300 s) frees the next slot. */
export const LOCK_STALE_MS = 6 * 60_000;

export type ScanJobDeps = {
  env: Env;
  kv: Kv;
  fetch?: Fetch;
  now?: number;
  /** Stand-ins for tests. */
  scanFn?: typeof scan;
  narrativesFn?: typeof loadNarratives;
  executorFn?: typeof runExecutor;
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
  try {
    const raw = (await kv.get(STATE_KEY).catch(() => null)) as Partial<State> | null;
    const state: State = { ...emptyState(), ...(raw ?? {}) };
    const cycle = env.CYCLE?.trim().toLowerCase() !== "off";
    const narratives = await (deps.narrativesFn ?? loadNarratives)(env, f).catch((e) => ({ list: [], note: `failed (${e instanceof Error ? e.message : String(e)})` }));
    const run = await (deps.scanFn ?? scan)({ config: DEFAULT_CONFIG, state, cycle, env, fetch: f, now, narratives });
    const report = run.report;
    const log: string[] = [`scan: ${report.ideas.length} idea(s), ${report.watch.length} on watch`];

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

    let settingsNote = "server variables";
    /** The executor was due and did not run, or stopped part-way: pushed below, never only logged. */
    let execProblem: { title: string; body: string } | null = null;
    if (env.CRON_EXECUTE?.trim().toLowerCase() === "true") {
      try {
        // Through the desk's own store, the one its pause is saved to and the agent path reads.
        const settings = await executorSettings(env, kv);
        settingsNote = settings.note;
        if (settings.env) {
          // In approval mode (the default) a live order goes to the desk's queue in this same store.
          report.execution = await (deps.executorFn ?? runExecutor)({ report, env: settings.env, fetch: f, now, propose: proposer(kv) });
          log.push(`executor: ${report.execution.mode}, ${report.execution.decisions.length} decision(s)`);
        } else {
          // Fail closed: without the saved settings the desk's pause and its tightened values are unknown.
          execProblem = { title: "Propr executor not run", body: `${settings.note}. No order was sent this run; the scan and its alerts went ahead.` };
          log.push(`executor: not run, ${settings.note}`);
        }
      } catch (e) {
        execProblem = { title: "Propr executor error", body: `The executor stopped with: ${why(e)}. It may have sent orders before that: check the Propr account.` };
        log.push(`executor: FAILED (${why(e)})`);
      }
    } else log.push("executor: off (CRON_EXECUTE is not true)");

    // The executor may have sent orders by now, so nothing below may stop the rest: each step is caught on its own, and
    // the executor's own push goes first, ahead of the store and the feed.
    const x = report.execution ? executionAlert(report.execution) : execProblem;
    await step("ntfy (propr)", async () => (x ? notify(x.title, x.body, env, f) : null));
    const saved = await step("state", async () => (await kv.set(STATE_KEY, run.state), null));
    await step("feed", () => publishReport(report, env, settingsNote, f));
    // One phone push per idea: a routine wake that went carries its ideas (its summary is the push), so ntfy only
    // pushes the fresh ideas below the routine's bar, or all of them when the wake did not go.
    let covered = new Set<Idea>();
    await step("routine", async () => {
      const r = await fireRoutine(report, env, f);
      covered = routineCovered(report, env, r);
      return `${r.status}, ${r.detail}${r.sessionUrl ? ` (${r.sessionUrl})` : ""}`;
    });
    await step("ntfy", async () => {
      const a = alertText(report, covered);
      return a ? notify(a.title, a.body, env, f) : "nothing fresh to push";
    });
    if (!saved) await step("ntfy (state)", () => notify("perp-radar: scan state not saved", "The store refused this run's state, so the next run can repeat this run's alerts.", env, f));
    // Narratives the scan tagged on an idea attach to the coin's open thesis (src/thesis/bridge.ts); never opens one.
    await step("theses", async () => {
      const n = await bridgeIdeaNarratives({ store: new ThesisStore(kv), now: () => new Date(now), log: (m) => log.push(`theses: ${m}`) }, report.ideas, new Date(now).toISOString());
      return n ? `${n} narrative row(s) attached` : null;
    });
    return { status: "done", report, log };
  } finally {
    // Only our own lock: a run that outlived the expiry must not free the lock of the run that took over.
    const held = (await kv.get(LOCK_KEY).catch(() => null)) as { id?: string } | null;
    if (held?.id === mine.id) await kv.del(LOCK_KEY).catch(() => {});
  }
}
