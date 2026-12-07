import { z } from "zod";
import type { Ctx, ToolDef } from "../core/context.ts";
import { NAME_RE, newId } from "../core/ids.ts";
import { fail, needsInput, notFound } from "../core/result.ts";
import type { JobRec, JobRunRec, ServiceRec } from "../core/types.ts";

/**
 * Scheduled jobs: a cron expression (+ IANA timezone) or a fixed interval, running a shell command in a service's
 * directory with its env, or an HTTP request to the service carrying its job token. The scheduler ticks every 15 s,
 * never overlaps runs of one job, retries with backoff and enforces a timeout. Missed fires while the daemon was
 * down run once at the next tick. DST: a wall time skipped by a spring-forward doesn't fire that day; a wall time
 * repeated by a fall-back fires once (the first).
 */

// ================================================================ cron

export interface Cron {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domStar: boolean;
  dowStar: boolean;
  source: string;
}

const MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

export class CronError extends Error {}

function parseField(field: string, min: number, max: number, names?: string[], nameBase = 0): { set: Set<number>; star: boolean } {
  const set = new Set<number>();
  const val = (s: string): number => {
    const lower = s.toLowerCase();
    if (names) {
      const i = names.indexOf(lower);
      if (i >= 0) return i + nameBase;
    }
    if (!/^\d+$/.test(s)) throw new CronError(`"${s}" is not a number${names ? " or name" : ""}`);
    const n = Number(s);
    if (n < min || n > max) throw new CronError(`${n} is outside ${min}-${max}`);
    return n;
  };
  let star = false;
  for (const item of field.split(",")) {
    if (item === "") throw new CronError(`empty list item in "${field}"`);
    const [rangePart, stepPart, extra] = item.split("/");
    if (extra !== undefined) throw new CronError(`bad step in "${item}"`);
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart) || Number(stepPart) < 1) throw new CronError(`bad step "${stepPart}"`);
      step = Number(stepPart);
    }
    let lo: number;
    let hi: number;
    if (rangePart === "*" || rangePart === "?") {
      lo = min;
      hi = max;
      if (stepPart === undefined) star = true;
    } else if (rangePart!.includes("-")) {
      const [a, b] = rangePart!.split("-");
      lo = val(a!);
      hi = val(b!);
      if (hi < lo) throw new CronError(`range ${rangePart} runs backwards`);
    } else {
      lo = val(rangePart!);
      hi = stepPart !== undefined ? max : lo;
    }
    for (let v = lo; v <= hi; v += step) set.add(v);
  }
  return { set, star };
}

/** Parse a 5-field cron expression or an @macro. Throws CronError with a readable reason. */
export function parseCron(expr: string): Cron {
  const src = expr.trim();
  const expanded = MACROS[src.toLowerCase()] ?? src;
  if (expanded.startsWith("@")) throw new CronError(`unknown macro ${src}`);
  const f = expanded.split(/\s+/);
  if (f.length !== 5) throw new CronError(`expected 5 fields (minute hour day-of-month month day-of-week), got ${f.length}`);
  const minute = parseField(f[0]!, 0, 59);
  const hour = parseField(f[1]!, 0, 23);
  const dom = parseField(f[2]!, 1, 31);
  const month = parseField(f[3]!, 1, 12, MONTHS, 1);
  const dow = parseField(f[4]!, 0, 7, DAYS, 0);
  if (dow.set.has(7)) {
    dow.set.delete(7);
    dow.set.add(0);
  }
  return { minute: minute.set, hour: hour.set, dom: dom.set, month: month.set, dow: dow.set, domStar: dom.star, dowStar: dow.star, source: src };
}

interface Wall {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  wd: number;
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
const WD: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function formatter(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" });
    fmtCache.set(tz, f);
  }
  return f;
}

export function isValidTimezone(tz: string): boolean {
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock fields of an instant in a time zone. */
export function wallClock(ms: number, tz: string): Wall {
  const w: Partial<Wall> = {};
  for (const p of formatter(tz).formatToParts(ms)) {
    switch (p.type) {
      case "year": w.y = Number(p.value); break;
      case "month": w.mo = Number(p.value); break;
      case "day": w.d = Number(p.value); break;
      case "hour": w.h = Number(p.value) % 24; break;
      case "minute": w.mi = Number(p.value); break;
      case "weekday": w.wd = WD[p.value] ?? 0; break;
    }
  }
  return w as Wall;
}

function dayMatches(c: Cron, w: Wall): boolean {
  if (!c.month.has(w.mo)) return false;
  const domOk = c.dom.has(w.d);
  const dowOk = c.dow.has(w.wd);
  if (c.domStar && c.dowStar) return true;
  if (c.domStar) return dowOk;
  if (c.dowStar) return domOk;
  return domOk || dowOk; // both restricted: either matches (classic cron OR rule)
}

const MIN = 60_000;

/**
 * Next fire strictly after `after` (ms), in `tz`. Walks forward in real minutes reading wall-clock fields with
 * Intl, skipping whole hours/days that can't match. Bounded to ~5 years; null if nothing matches (e.g. Feb 30).
 */
export function nextCronRun(cron: Cron | string, tz: string, after: number): number | null {
  const c = typeof cron === "string" ? parseCron(cron) : cron;
  let t = Math.floor(after / MIN) * MIN + MIN;
  const limit = after + 5 * 366 * 86400_000;
  let guard = 0;
  while (t <= limit && guard++ < 500_000) {
    const w = wallClock(t, tz);
    if (!dayMatches(c, w)) {
      const left = (24 * 60 - (w.h * 60 + w.mi)); // wall minutes to the next midnight
      // Never overshoot: DST can shorten a day by up to an hour.
      t += left > 60 ? (left - 60) * MIN : (60 - w.mi) * MIN;
      continue;
    }
    if (!c.hour.has(w.h)) {
      t += (60 - w.mi) * MIN;
      continue;
    }
    if (!c.minute.has(w.mi)) {
      t += MIN;
      continue;
    }
    // Fall-back repeat: the same wall minute already happened 30 or 60 real minutes ago → fired then, skip.
    const repeat = [30, 60].some((d) => {
      const p = wallClock(t - d * MIN, tz);
      return p.y === w.y && p.mo === w.mo && p.d === w.d && p.h === w.h && p.mi === w.mi;
    });
    if (repeat) {
      t += MIN;
      continue;
    }
    return t;
  }
  return null;
}

/** "30s" | "5m" | "1h" | "1d" (also "90", "1h30m") → seconds. */
export function parseDuration(s: string): number {
  const str = String(s).trim().toLowerCase();
  if (/^\d+$/.test(str)) return Number(str);
  const re = /(\d+)\s*(ms|s|m|h|d)/g;
  let total = 0;
  let consumed = "";
  for (const m of str.matchAll(re)) {
    const n = Number(m[1]);
    total += m[2] === "s" ? n : m[2] === "m" ? n * 60 : m[2] === "h" ? n * 3600 : m[2] === "d" ? n * 86400 : n / 1000;
    consumed += m[0];
  }
  if (!consumed || consumed.replace(/\s/g, "") !== str.replace(/\s/g, "")) throw new CronError(`"${s}" is not a duration like 30s, 5m, 1h or 1d`);
  return total;
}

export function parseRequest(r: string): { method: string; path: string } {
  const m = /^\s*(?:([A-Za-z]+)\s+)?(\/\S*)\s*$/.exec(r);
  if (!m) throw needsInput("invalid_request", `request "${r}" should look like "POST /tasks/report".`);
  return { method: (m[1] ?? "POST").toUpperCase(), path: m[2]! };
}

// ================================================================ running

const OUTPUT_CAP = 64 * 1024;
const MAX_RUNS_PER_JOB = 100;

/** Tunables (tests shrink them). */
export const jobTiming = {
  tickMs: 15_000,
  /** Delay before retry n (1-based). */
  backoffMs: (n: number) => Math.min(60_000, 5_000 * 2 ** (n - 1)),
};

const running = new Map<string, { run: JobRunRec; done: Promise<JobRunRec> }>();

function cap(s: string): string {
  if (Buffer.byteLength(s) <= OUTPUT_CAP) return s;
  const tail = Buffer.from(s).subarray(-OUTPUT_CAP + 64).toString("utf8");
  return `[output truncated to the last 64 KB]\n${tail}`;
}

function computeNext(job: Pick<JobRec, "schedule" | "timezone" | "every_secs">, fromMs: number): string | null {
  if (job.every_secs) return new Date(fromMs + job.every_secs * 1000).toISOString();
  if (job.schedule) {
    const n = nextCronRun(job.schedule, job.timezone, fromMs);
    return n === null ? null : new Date(n).toISOString();
  }
  return null;
}

interface AttemptResult {
  ok: boolean;
  exit_code: number | null;
  http_status?: number;
  output: string;
  error?: string;
}

async function attempt(ctx: Ctx, job: JobRec, svc: ServiceRec): Promise<AttemptResult> {
  if (job.command) {
    const server = ctx.store.get("servers", svc.server_id);
    if (!server) return { ok: false, exit_code: null, output: "", error: `Service ${svc.name} has no server ${svc.server_id}.` };
    const r = await ctx.driver(server.driver).exec(server, job.command, { cwd: svc.dir, env: ctx.services.envFor(svc), timeoutSecs: job.timeout_secs });
    const output = [r.stdout, r.stderr].filter(Boolean).join(r.stdout && r.stderr && !r.stdout.endsWith("\n") ? "\n" : "");
    if (r.timed_out) return { ok: false, exit_code: r.exit_code, output, error: `Timed out after ${job.timeout_secs}s.` };
    if (r.exit_code !== 0) return { ok: false, exit_code: r.exit_code, output, error: r.signal ? `Killed by ${r.signal}.` : `Exited with code ${r.exit_code}.` };
    return { ok: true, exit_code: 0, output };
  }
  const { method, path } = parseRequest(job.request ?? "");
  if (!svc.port) return { ok: false, exit_code: null, output: "", error: `Service ${svc.name} has no port; request jobs need a web service.` };
  try {
    const res = await fetch(`http://127.0.0.1:${svc.port}${path}`, {
      method,
      headers: { "Ample-Job-Token": svc.job_token, "Outpost-Job-Token": svc.job_token, "User-Agent": "outpost-job", "X-Outpost-Job": job.name },
      signal: AbortSignal.timeout(job.timeout_secs * 1000),
    });
    const body = await res.text();
    const ok = res.status >= 200 && res.status < 300;
    return { ok, exit_code: null, http_status: res.status, output: body, ...(ok ? {} : { error: `${method} ${path} answered ${res.status}.` }) };
  } catch (e) {
    const name = (e as Error).name;
    const msg = name === "TimeoutError" || name === "AbortError" ? `Timed out after ${job.timeout_secs}s.` : `${method} ${path} failed: ${(e as Error).message}`;
    return { ok: false, exit_code: null, output: "", error: msg };
  }
}

function logLines(ctx: Ctx, svcId: string, stream: "stdout" | "stderr" | "system", text: string): void {
  for (const line of text.split("\n")) if (line.length) ctx.logs.append(svcId, "job", stream, line);
}

function pruneRuns(ctx: Ctx, jobId: string): void {
  const runs = ctx.store.all("jobRuns").filter((r) => r.job_id === jobId).sort((a, b) => b.started_at.localeCompare(a.started_at));
  for (const r of runs.slice(MAX_RUNS_PER_JOB)) ctx.store.delete("jobRuns", r.id);
}

/**
 * Start a run unless one is in flight (then that one is returned with already_running). `done` settles when the
 * run finishes (all attempts).
 */
export function startRun(ctx: Ctx, job: JobRec, trigger: JobRunRec["trigger"]): { run: JobRunRec; done: Promise<JobRunRec>; already_running: boolean } {
  const cur = running.get(job.id);
  if (cur) return { ...cur, already_running: true };
  const now = ctx.now();
  const run: JobRunRec = { id: newId("run"), job_id: job.id, trigger, status: "running", attempt: 1, exit_code: null, output: "", started_at: now, finished_at: null, created_at: now, updated_at: now };
  ctx.store.put("jobRuns", run);
  const done = (async () => {
    const svc = ctx.store.get("services", job.service_id);
    let output = "";
    let last: AttemptResult = { ok: false, exit_code: null, output: "", error: "not run" };
    const attempts = 1 + Math.max(0, Math.min(5, job.retries));
    for (let n = 1; n <= attempts; n++) {
      if (!svc) {
        last = { ok: false, exit_code: null, output: "", error: `Service ${job.service_id} no longer exists.` };
        break;
      }
      ctx.store.patch("jobRuns", run.id, { attempt: n });
      ctx.logs.append(svc.id, "job", "system", `job ${job.name}: ${trigger} run ${run.id} attempt ${n}/${attempts} started`);
      try {
        last = await attempt(ctx, job, svc);
      } catch (e) {
        last = { ok: false, exit_code: null, output: "", error: (e as Error).message };
      }
      logLines(ctx, svc.id, "stdout", last.output);
      ctx.logs.append(svc.id, "job", "system", `job ${job.name}: attempt ${n} ${last.ok ? "succeeded" : `failed: ${last.error}`}`);
      output += (attempts > 1 ? `--- attempt ${n} ---\n` : "") + last.output + (last.ok || !last.error ? "" : `${last.output && !last.output.endsWith("\n") ? "\n" : ""}[${last.error}]\n`);
      ctx.store.patch("jobRuns", run.id, { output: cap(output) });
      if (last.ok) break;
      if (n < attempts) await Bun.sleep(jobTiming.backoffMs(n));
    }
    const fin = ctx.store.patch("jobRuns", run.id, {
      status: last.ok ? "succeeded" : "failed",
      exit_code: last.exit_code,
      ...(last.http_status !== undefined ? { http_status: last.http_status } : {}),
      output: cap(output),
      finished_at: ctx.now(),
      ...(last.ok ? {} : { error: last.error }),
    });
    pruneRuns(ctx, job.id);
    return fin;
  })().finally(() => running.delete(job.id));
  running.set(job.id, { run, done });
  return { run, done, already_running: false };
}

export function isRunning(jobId: string): boolean {
  return running.has(jobId);
}

/** The scheduler. `getCtx` is late-bound so the runtime can build Ctx after creating it. */
export function createScheduler(getCtx: () => Ctx): { start(): void; stop(): void; tick(): Promise<void>; runNow(jobId: string, trigger?: JobRunRec["trigger"]): Promise<JobRunRec> } {
  let timer: ReturnType<typeof setInterval> | null = null;
  const tick = async () => {
    const ctx = getCtx();
    const nowMs = Date.parse(ctx.now());
    for (const job of ctx.store.all("jobs")) {
      if (!job.enabled) continue;
      if (!job.next_run_at) {
        const n = computeNext(job, nowMs);
        if (n) ctx.store.patch("jobs", job.id, { next_run_at: n });
        continue;
      }
      if (Date.parse(job.next_run_at) > nowMs) continue;
      ctx.store.patch("jobs", job.id, { next_run_at: computeNext(job, nowMs) });
      if (running.has(job.id)) {
        ctx.logs.append(job.service_id, "job", "system", `job ${job.name}: skipped a scheduled run, the previous one is still running`);
        continue;
      }
      startRun(ctx, job, "schedule").done.catch(() => null);
    }
  };
  return {
    start() {
      if (timer) return;
      tick().catch(() => null);
      timer = setInterval(() => tick().catch(() => null), jobTiming.tickMs);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    tick,
    async runNow(jobId, trigger = "manual") {
      const ctx = getCtx();
      const job = ctx.store.get("jobs", jobId) ?? ctx.store.find("jobs", jobId);
      if (!job) throw notFound("job", jobId);
      return startRun(ctx, job, trigger).done;
    },
  };
}

// ================================================================ tools

function mustJob(ctx: Ctx, ref: string): JobRec {
  const j = ctx.store.find("jobs", ref);
  if (!j) throw notFound("job", ref);
  return j;
}

function mustService(ctx: Ctx, ref: string): ServiceRec {
  const s = ctx.services.resolve(ref);
  if (!s) throw notFound("service", ref);
  return s;
}

function runView(r: JobRunRec) {
  return {
    id: r.id,
    trigger: r.trigger,
    status: r.status,
    attempt: r.attempt,
    exit_code: r.exit_code,
    ...(r.http_status !== undefined ? { http_status: r.http_status } : {}),
    started_at: r.started_at,
    finished_at: r.finished_at,
    duration_ms: r.finished_at ? Date.parse(r.finished_at) - Date.parse(r.started_at) : null,
    ...(r.error ? { error: r.error } : {}),
    output: r.output,
  };
}

function runsOf(ctx: Ctx, jobId: string): JobRunRec[] {
  return ctx.store.all("jobRuns").filter((r) => r.job_id === jobId).sort((a, b) => b.started_at.localeCompare(a.started_at) || b.created_at.localeCompare(a.created_at));
}

function fmtEvery(secs: number): string {
  if (secs % 86400 === 0) return `${secs / 86400}d`;
  if (secs % 3600 === 0) return `${secs / 3600}h`;
  if (secs % 60 === 0) return `${secs / 60}m`;
  return `${secs}s`;
}

function jobView(ctx: Ctx, j: JobRec) {
  const svc = ctx.store.get("services", j.service_id);
  const last = runsOf(ctx, j.id)[0];
  return {
    id: j.id,
    name: j.name,
    service: svc ? { id: svc.id, name: svc.name } : { id: j.service_id, name: null },
    ...(j.schedule ? { schedule: j.schedule, timezone: j.timezone } : {}),
    ...(j.every_secs ? { every: fmtEvery(j.every_secs) } : {}),
    ...(j.command ? { command: j.command } : {}),
    ...(j.request ? { request: j.request } : {}),
    retries: j.retries,
    timeout: fmtEvery(j.timeout_secs),
    enabled: j.enabled,
    running: running.has(j.id),
    next_run_at: j.enabled ? j.next_run_at : null,
    last_run: last ? { id: last.id, status: last.status, started_at: last.started_at, finished_at: last.finished_at } : null,
    created_at: j.created_at,
    updated_at: j.updated_at,
  };
}

const def = <S extends z.ZodObject>(t: ToolDef<S>): ToolDef => t as unknown as ToolDef;
const nameArg = { name: z.string().min(1).describe("Job name or ID") };

export const tools: ToolDef[] = [
  def({
    name: "job_create",
    description:
      "Run a command or an HTTP request on one of your services on a schedule. The job runs in the service's directory with its environment. Give one schedule (schedule cron with timezone, or every) and one target (command, or request like \"POST /tasks/report\", sent with header Ample-Job-Token / Outpost-Job-Token). Same arguments again change nothing; different ones update the job.",
    input: z.object({
      name: z.string().regex(NAME_RE).describe("Job name (lowercase letters, digits, hyphens)"),
      service: z.string().min(1).describe("Service it runs on: deployment ID or app name"),
      schedule: z.string().optional().describe('Cron: minute hour day-of-month month day-of-week, e.g. "0 8 * * *", or @hourly/@daily/@weekly/@monthly/@yearly'),
      timezone: z.string().default("UTC").describe("IANA time zone for schedule, e.g. America/New_York"),
      every: z.string().optional().describe("Fixed interval instead of a schedule: 30s, 5m, 1h, 1d"),
      command: z.string().optional().describe('Shell command run in the service directory, e.g. "bun run scripts/report.ts"'),
      request: z.string().optional().describe('HTTP request to the service instead, e.g. "POST /tasks/report"'),
      retries: z.number().int().min(0).max(5).default(0).describe("Retries after a failed run (0-5)"),
      timeout: z.string().default("10m").describe("Longest a run may take, e.g. 10m"),
    }),
    async run(a, ctx) {
      if ((a.schedule ? 1 : 0) + (a.every ? 1 : 0) !== 1) throw needsInput("schedule_required", "Give exactly one of schedule (cron) or every (e.g. 5m).");
      if ((a.command ? 1 : 0) + (a.request ? 1 : 0) !== 1) throw needsInput("target_required", 'Give exactly one of command or request (e.g. "POST /tasks/report").');
      const svc = mustService(ctx, a.service);
      if (a.schedule) {
        try {
          parseCron(a.schedule);
        } catch (e) {
          throw needsInput("invalid_schedule", `schedule "${a.schedule}": ${(e as Error).message}.`);
        }
        if (!isValidTimezone(a.timezone)) throw needsInput("invalid_timezone", `"${a.timezone}" is not an IANA time zone (e.g. Europe/Berlin).`);
      }
      let every_secs: number | undefined;
      if (a.every) {
        try {
          every_secs = parseDuration(a.every);
        } catch (e) {
          throw needsInput("invalid_every", (e as Error).message);
        }
        if (every_secs < 30) throw needsInput("invalid_every", "every must be at least 30s.");
      }
      let timeout_secs: number;
      try {
        timeout_secs = parseDuration(a.timeout);
      } catch (e) {
        throw needsInput("invalid_timeout", (e as Error).message);
      }
      if (timeout_secs < 1 || timeout_secs > 24 * 3600) throw needsInput("invalid_timeout", "timeout must be between 1s and 24h.");
      if (a.request) {
        parseRequest(a.request);
        if (!svc.port) throw needsInput("no_port", `Service ${svc.name} has no port, so a request job can't reach it. Use command instead.`);
      }

      const spec = {
        service_id: svc.id,
        schedule: a.schedule || undefined,
        timezone: a.schedule ? a.timezone : "UTC",
        every_secs,
        command: a.command || undefined,
        request: a.request || undefined,
        retries: a.retries,
        timeout_secs,
      };
      const existing = ctx.store.all("jobs").find((j) => j.name === a.name);
      if (existing) {
        const same = (Object.keys(spec) as (keyof typeof spec)[]).every((k) => (existing[k] ?? undefined) === (spec[k] ?? undefined));
        if (same) return { unchanged: true, job: jobView(ctx, existing) };
        const scheduleChanged = existing.schedule !== spec.schedule || existing.every_secs !== spec.every_secs || existing.timezone !== spec.timezone;
        const next = scheduleChanged ? computeNext(spec, Date.parse(ctx.now())) : existing.next_run_at;
        const updated: JobRec = { ...existing, ...spec, next_run_at: next, updated_at: ctx.now() };
        for (const k of ["schedule", "every_secs", "command", "request"] as const) if (updated[k] === undefined) delete updated[k];
        ctx.store.put("jobs", updated);
        return { updated: true, job: jobView(ctx, updated) };
      }
      const now = ctx.now();
      const rec: JobRec = { id: newId("job"), name: a.name, ...spec, next_run_at: computeNext(spec, Date.parse(now)), enabled: true, created_at: now, updated_at: now };
      for (const k of ["schedule", "every_secs", "command", "request"] as const) if (rec[k] === undefined) delete rec[k];
      ctx.store.put("jobs", rec);
      return { created: true, job: jobView(ctx, rec), hint: "Test it with job_run (wait: true)." };
    },
  }),
  def({
    name: "job_get",
    description: "Show a job: schedule, next run, limits and its last 5 runs",
    input: z.object(nameArg),
    untracked: true,
    async run(a, ctx) {
      const j = mustJob(ctx, a.name);
      return { job: jobView(ctx, j), runs: runsOf(ctx, j.id).slice(0, 5).map(runView) };
    },
  }),
  def({
    name: "job_list",
    description: "List scheduled jobs and when each runs next",
    input: z.object({ service: z.string().optional().describe("Only jobs on this service (deployment ID or app name)") }),
    untracked: true,
    async run(a, ctx) {
      let jobs = ctx.store.all("jobs");
      if (a.service) {
        const svc = mustService(ctx, a.service);
        jobs = jobs.filter((j) => j.service_id === svc.id);
      }
      return { jobs: jobs.sort((x, y) => x.name.localeCompare(y.name)).map((j) => jobView(ctx, j)) };
    },
  }),
  def({
    name: "job_run",
    description: "Run a job now. With wait it returns when the run finishes (status failed if the run failed), with its output",
    input: z.object({
      ...nameArg,
      wait: z.boolean().default(false).describe("Wait for the run to finish"),
      wait_secs: z.number().int().min(0).optional().describe("Most seconds to wait (default: the job's timeout plus 3 minutes)"),
    }),
    async run(a, ctx) {
      const j = mustJob(ctx, a.name);
      const { run, done, already_running } = startRun(ctx, j, "manual");
      if (!a.wait) return { run: runView(run), already_running, hint: `See it with job_runs (name: ${j.name}).` };
      const waitMs = (a.wait_secs ?? j.timeout_secs + 180) * 1000;
      const fin = await Promise.race([done, Bun.sleep(waitMs).then(() => null)]);
      if (!fin) return { run: runView(ctx.store.get("jobRuns", run.id) ?? run), already_running, still_running: true };
      if (fin.status === "failed") {
        throw fail("job_failed", `Job ${j.name} failed after ${fin.attempt} attempt(s): ${fin.error ?? "unknown error"}`, { run: runView(fin), who_acts: "the app's code or the job's command", next_action: "Read the output, fix the command or the endpoint, then job_run again." });
      }
      return { run: runView(fin), already_running };
    },
  }),
  def({
    name: "job_runs",
    description: "Show a job's recent runs, newest first",
    input: z.object({ ...nameArg, limit: z.number().int().min(1).max(100).default(20).describe("How many runs (at most 100)") }),
    untracked: true,
    async run(a, ctx) {
      const j = mustJob(ctx, a.name);
      return { job: { id: j.id, name: j.name }, runs: runsOf(ctx, j.id).slice(0, a.limit).map(runView) };
    },
  }),
  def({
    name: "job_delete",
    description: "Delete a job and its run history",
    destructive: true,
    input: z.object(nameArg),
    async run(a, ctx) {
      const j = mustJob(ctx, a.name);
      ctx.store.delete("jobs", j.id);
      for (const r of runsOf(ctx, j.id)) ctx.store.delete("jobRuns", r.id);
      return { deleted: true, id: j.id, name: j.name };
    },
  }),
  def({
    name: "job_pause",
    description: "Stop a job from running on its schedule (manual runs still work)",
    input: z.object(nameArg),
    async run(a, ctx) {
      const j = mustJob(ctx, a.name);
      const rec = j.enabled ? ctx.store.patch("jobs", j.id, { enabled: false }) : j;
      return { job: jobView(ctx, rec) };
    },
  }),
  def({
    name: "job_resume",
    description: "Resume a paused job's schedule",
    input: z.object(nameArg),
    async run(a, ctx) {
      const j = mustJob(ctx, a.name);
      const rec = j.enabled ? j : ctx.store.patch("jobs", j.id, { enabled: true, next_run_at: computeNext(j, Date.parse(ctx.now())) });
      return { job: jobView(ctx, rec) };
    },
  }),
];
