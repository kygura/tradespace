// One scheduled scan on the desk's server (GET /api/cron/scan, run by Vercel's schedule): the same run the CLI makes
// with --notify --publish --routine, with the scan's state in the desk's store instead of state/state.json.
//
// The Propr executor runs only when CRON_EXECUTE=true, and then by its own rules (a dry run unless PROPR_LIVE=true and
// the key and account are set). Without CRON_EXECUTE the desk's server places no order.
import { DEFAULT_CONFIG } from "./config.ts";
import { alertText } from "./format.ts";
import { executionAlert } from "./exec/format.ts";
import { runExecutor } from "./exec/execute.ts";
import { fetchPageSettings, mergeSettings, publishReport } from "./feed.ts";
import type { Fetch } from "./http.ts";
import type { Kv } from "./journal/store.ts";
import { notify } from "./notify.ts";
import { fireRoutine } from "./routine.ts";
import { emptyState, scan, type State } from "./scan.ts";
import type { Report } from "./types.ts";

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
    const run = await (deps.scanFn ?? scan)({ config: DEFAULT_CONFIG, state, cycle, env, fetch: f, now });
    const report = run.report;
    const log: string[] = [`scan: ${report.ideas.length} idea(s), ${report.watch.length} on watch`];

    let settingsNote = "server variables";
    if (env.CRON_EXECUTE?.trim().toLowerCase() === "true") {
      const page = await fetchPageSettings(env, f);
      settingsNote = page.note;
      report.execution = await (deps.executorFn ?? runExecutor)({ report, env: mergeSettings(env, page.env), fetch: f, now });
      log.push(`executor: ${report.execution.mode}, ${report.execution.decisions.length} decision(s)`);
    } else log.push("executor: off (CRON_EXECUTE is not true)");

    await kv.set(STATE_KEY, run.state);
    log.push(`feed: ${await publishReport(report, env, settingsNote, f)}`);
    const a = alertText(report);
    log.push(`ntfy: ${a ? await notify(a.title, a.body, env, f) : "nothing fresh to push"}`);
    const x = report.execution ? executionAlert(report.execution) : null;
    if (x) log.push(`ntfy (propr): ${await notify(x.title, x.body, env, f)}`);
    const r = await fireRoutine(report, env, f);
    log.push(`routine: ${r.status}, ${r.detail}${r.sessionUrl ? ` (${r.sessionUrl})` : ""}`);
    return { status: "done", report, log };
  } finally {
    // Only our own lock: a run that outlived the expiry must not free the lock of the run that took over.
    const held = (await kv.get(LOCK_KEY).catch(() => null)) as { id?: string } | null;
    if (held?.id === mine.id) await kv.del(LOCK_KEY).catch(() => {});
  }
}
