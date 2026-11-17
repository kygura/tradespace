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
export const LOCK_KEY = "scan:lock";
/** A run that started this long ago is taken as dead; its lock no longer holds. */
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
  // Best effort: the store has no compare-and-set, but two schedule calls minutes apart never race in practice.
  const lock = (await kv.get(LOCK_KEY).catch(() => null)) as { startedAt?: number } | null;
  if (lock?.startedAt && now - lock.startedAt < LOCK_STALE_MS) return { status: "busy", startedAt: new Date(lock.startedAt).toISOString() };
  await kv.set(LOCK_KEY, { startedAt: now });
  try {
    const raw = (await kv.get(STATE_KEY).catch(() => null)) as Partial<State> | null;
    const state: State = { ...emptyState(), ...(raw ?? {}) };
    const cycleEnv = env.HL_CYCLES_URL?.trim();
    const cycleUrl = cycleEnv === "off" ? null : cycleEnv || undefined;
    const run = await (deps.scanFn ?? scan)({ config: DEFAULT_CONFIG, state, cycleUrl, fetch: f, now });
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
    await kv.set(LOCK_KEY, null).catch(() => {});
  }
}
