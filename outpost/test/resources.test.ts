import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import type { Ctx, Driver, ExecResult, LogEntry, Services, ToolDef } from "../src/core/context.ts";
import { type Envelope, toEnvelope } from "../src/core/result.ts";
import { Store } from "../src/core/store.ts";
import type { ServerRec, ServiceRec } from "../src/core/types.ts";
import * as buckets from "../src/modules/buckets.ts";
import * as databases from "../src/modules/databases.ts";
import * as email from "../src/modules/email.ts";
import * as jobs from "../src/modules/jobs.ts";

// ---------------------------------------------------------------- harness

const homes: string[] = [];
afterAll(() => {
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

type ExecFn = (server: ServerRec, command: string | string[], opts?: { cwd?: string; env?: Record<string, string>; timeoutSecs?: number }) => Promise<ExecResult>;

function makeCtx() {
  const home = mkdtempSync(join(tmpdir(), "outpost-res-"));
  homes.push(home);
  const config = loadConfig({ OUTPOST_HOME: home, OUTPOST_API_BASE: "http://api.test", OUTPOST_PUBLIC_BASE: "https://apps.test" });
  const store = new Store(null);
  const logs: (LogEntry & { svc: string })[] = [];
  let port = 30000;
  const exec: { fn: ExecFn } = {
    fn: async () => ({ exit_code: 0, signal: null, stdout: "ok\n", stderr: "", timed_out: false, duration_ms: 1 }),
  };
  const driver = {
    kind: "local",
    create: async () => {},
    destroy: async () => {},
    hostPath: (_s: ServerRec, p: string) => p,
    exec: (s: ServerRec, c: string | string[], o?: { cwd?: string; env?: Record<string, string>; timeoutSecs?: number }) => exec.fn(s, c, o),
    spawn: () => {
      throw new Error("not in tests");
    },
  } as unknown as Driver;
  const services = {
    resolve: (ref: string) => store.find("services", ref),
    envFor: (svc: ServiceRec) => ({ ...svc.env, PORT: String(svc.port ?? ""), OUTPOST_JOB_TOKEN: svc.job_token }),
    allocatePort: () => port++,
  } as unknown as Services;
  const ctx: Ctx = {
    config,
    store,
    driver: () => driver,
    logs: {
      append: (svc, kind, stream, line) => logs.push({ svc, ts: new Date().toISOString(), kind, stream, line }),
      tail: () => [],
      subscribe: () => () => {},
    },
    services,
    deployer: { deploy: async () => ({}) },
    server: (ref) => store.find("servers", ref)!,
    now: () => new Date().toISOString(),
  };
  return { ctx, home, logs, exec };
}

function addService(ctx: Ctx, name: string, extra: Partial<ServiceRec> = {}): ServiceRec {
  const now = ctx.now();
  if (!ctx.store.get("servers", "srv_test")) {
    ctx.store.put("servers", { id: "srv_test", name: "box", template: "bun-1", size: "s", driver: "local", root: "/tmp", volumes: [], state: "running", holds: [], created_at: now, updated_at: now });
  }
  const svc: ServiceRec = {
    id: `dep_${name}`, name, links: [], server_id: "srv_test", kind: "web", dir: "/srv/app", command: "bun run start", env: {}, port: null,
    public: true, health_path: "/", desired: "running", status: "running", pid: 1, restarts: 0, last_exit: null, started_at: now,
    job_token: `tok-${name}`, created_at: now, updated_at: now, ...extra,
  };
  ctx.store.put("services", svc);
  return svc;
}

async function call(ctx: Ctx, list: ToolDef[], name: string, args: Record<string, unknown>): Promise<Envelope> {
  const t = list.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  const parsed = t.input.safeParse(args);
  if (!parsed.success) return { status: "needs_input", error: { code: "invalid_arguments", message: parsed.error.message } };
  try {
    return { status: "ok", ...(await t.run(parsed.data as never, ctx)) };
  } catch (e) {
    return toEnvelope(e);
  }
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const at = (s: string) => Date.parse(s);

// ---------------------------------------------------------------- cron

describe("cron", () => {
  test("UTC basics, steps, ranges, lists", () => {
    expect(iso(jobs.nextCronRun("0 8 * * *", "UTC", at("2026-12-07T08:00:00Z")))).toBe("2026-12-08T08:00:00.000Z");
    expect(iso(jobs.nextCronRun("0 8 * * *", "UTC", at("2026-12-07T07:59:30Z")))).toBe("2026-12-07T08:00:00.000Z");
    // Saturday noon → Monday 09:00
    expect(iso(jobs.nextCronRun("*/15 9-17 * * 1-5", "UTC", at("2026-12-05T12:00:00Z")))).toBe("2026-12-07T09:00:00.000Z");
    expect(iso(jobs.nextCronRun("*/15 9-17 * * 1-5", "UTC", at("2026-12-07T09:00:00Z")))).toBe("2026-12-07T09:15:00.000Z");
    expect(iso(jobs.nextCronRun("5,10,50 * * * *", "UTC", at("2026-12-07T10:11:00Z")))).toBe("2026-12-07T10:50:00.000Z");
    expect(iso(jobs.nextCronRun("10-20/5 3 * * *", "UTC", at("2026-12-07T03:16:00Z")))).toBe("2026-12-07T03:20:00.000Z");
    expect(iso(jobs.nextCronRun("7/20 * * * *", "UTC", at("2026-12-07T03:28:00Z")))).toBe("2026-12-07T03:47:00.000Z");
  });

  test("names, macros, DOM/DOW OR rule, impossible dates", () => {
    // Monday 2026-12-07 → Wednesday
    expect(iso(jobs.nextCronRun("0 0 * * mon,WED", "UTC", at("2026-12-07T00:00:00Z")))).toBe("2026-12-09T00:00:00.000Z");
    expect(iso(jobs.nextCronRun("0 0 1 jan-mar *", "UTC", at("2026-12-07T00:00:00Z")))).toBe("2027-01-01T00:00:00.000Z");
    expect(iso(jobs.nextCronRun("0 0 * * 7", "UTC", at("2026-12-07T00:00:00Z")))).toBe("2026-12-13T00:00:00.000Z"); // 7 = Sunday
    // 13th OR Friday: Friday Dec 11 comes first
    expect(iso(jobs.nextCronRun("0 0 13 * fri", "UTC", at("2026-12-07T00:00:00Z")))).toBe("2026-12-11T00:00:00.000Z");
    expect(iso(jobs.nextCronRun("0 0 13 * fri", "UTC", at("2026-12-11T00:00:00Z")))).toBe("2026-12-13T00:00:00.000Z");
    expect(iso(jobs.nextCronRun("@hourly", "UTC", at("2026-12-07T10:30:00Z")))).toBe("2026-12-07T11:00:00.000Z");
    expect(iso(jobs.nextCronRun("@daily", "UTC", at("2026-12-07T10:30:00Z")))).toBe("2026-12-08T00:00:00.000Z");
    expect(iso(jobs.nextCronRun("@weekly", "UTC", at("2026-12-07T10:30:00Z")))).toBe("2026-12-13T00:00:00.000Z");
    expect(iso(jobs.nextCronRun("@monthly", "UTC", at("2026-12-07T10:30:00Z")))).toBe("2027-01-01T00:00:00.000Z");
    expect(iso(jobs.nextCronRun("@yearly", "UTC", at("2026-12-07T10:30:00Z")))).toBe("2027-01-01T00:00:00.000Z");
    expect(iso(jobs.nextCronRun("0 0 29 2 *", "UTC", at("2026-12-07T00:00:00Z")))).toBe("2028-02-29T00:00:00.000Z");
    expect(jobs.nextCronRun("0 0 30 2 *", "UTC", at("2026-12-07T00:00:00Z"))).toBeNull();
    for (const bad of ["* * *", "60 * * * *", "* 24 * * *", "0 0 0 * *", "0 0 * 13 *", "0 0 * * foo", "*/0 * * * *", "5-1 * * * *", "@sometimes"]) {
      expect(() => jobs.parseCron(bad)).toThrow();
    }
  });

  test("time zones and DST", () => {
    // 08:00 New York in December is EST (UTC-5)
    expect(iso(jobs.nextCronRun("0 8 * * *", "America/New_York", at("2026-12-07T00:00:00Z")))).toBe("2026-12-07T13:00:00.000Z");
    // Nepal is UTC+5:45
    expect(iso(jobs.nextCronRun("0 0 * * *", "Asia/Kathmandu", at("2026-12-07T00:00:00Z")))).toBe("2026-12-07T18:15:00.000Z");
    // Spring forward 2026-03-08: 09:00 is EDT (UTC-4) that day
    expect(iso(jobs.nextCronRun("0 9 * * *", "America/New_York", at("2026-03-07T15:00:00Z")))).toBe("2026-03-08T13:00:00.000Z");
    // 02:30 doesn't exist on 2026-03-08 in New York: next is the 9th
    expect(iso(jobs.nextCronRun("30 2 * * *", "America/New_York", at("2026-03-08T00:00:00Z")))).toBe("2026-03-09T06:30:00.000Z");
    // Fall back 2026-11-01: 01:30 happens twice; fire once (EDT), then next day (EST)
    expect(iso(jobs.nextCronRun("30 1 * * *", "America/New_York", at("2026-11-01T05:00:00Z")))).toBe("2026-11-01T05:30:00.000Z");
    expect(iso(jobs.nextCronRun("30 1 * * *", "America/New_York", at("2026-11-01T05:30:00Z")))).toBe("2026-11-02T06:30:00.000Z");
    // Hourly across fall-back: wall 01:00 repeats → only once
    const fires: string[] = [];
    let t = at("2026-11-01T03:30:00Z");
    for (let i = 0; i < 4; i++) {
      t = jobs.nextCronRun("0 * * * *", "America/New_York", t)!;
      fires.push(new Date(t).toISOString());
    }
    expect(fires).toEqual(["2026-11-01T04:00:00.000Z", "2026-11-01T05:00:00.000Z", "2026-11-01T07:00:00.000Z", "2026-11-01T08:00:00.000Z"]);
    // Berlin weekly Monday 07:00 (CET, UTC+1)
    expect(iso(jobs.nextCronRun("0 7 * * mon", "Europe/Berlin", at("2026-12-07T07:00:00Z")))).toBe("2026-12-14T06:00:00.000Z");
    expect(jobs.isValidTimezone("Mars/Olympus")).toBe(false);
  });

  test("every / durations", () => {
    expect(jobs.parseDuration("30s")).toBe(30);
    expect(jobs.parseDuration("5m")).toBe(300);
    expect(jobs.parseDuration("1h")).toBe(3600);
    expect(jobs.parseDuration("1d")).toBe(86400);
    expect(jobs.parseDuration("1h30m")).toBe(5400);
    expect(jobs.parseDuration("90")).toBe(90);
    for (const bad of ["", "5x", "m5", "1h junk"]) expect(() => jobs.parseDuration(bad)).toThrow();
  });
});

// ---------------------------------------------------------------- jobs

describe("jobs", () => {
  beforeEach(() => {
    jobs.jobTiming.backoffMs = () => 5;
  });

  test("create validates, is idempotent, updates on change", async () => {
    const { ctx } = makeCtx();
    addService(ctx, "web");
    expect((await call(ctx, jobs.tools, "job_create", { name: "r", service: "web", command: "x" })).error?.code).toBe("schedule_required");
    expect((await call(ctx, jobs.tools, "job_create", { name: "r", service: "web", every: "5m", schedule: "@daily", command: "x" })).error?.code).toBe("schedule_required");
    expect((await call(ctx, jobs.tools, "job_create", { name: "r", service: "web", every: "5m" })).error?.code).toBe("target_required");
    expect((await call(ctx, jobs.tools, "job_create", { name: "r", service: "web", every: "5m", command: "x", request: "POST /x" })).error?.code).toBe("target_required");
    expect((await call(ctx, jobs.tools, "job_create", { name: "r", service: "nope", every: "5m", command: "x" })).error?.code).toBe("not_found");
    expect((await call(ctx, jobs.tools, "job_create", { name: "r", service: "web", schedule: "61 * * * *", command: "x" })).error?.code).toBe("invalid_schedule");
    expect((await call(ctx, jobs.tools, "job_create", { name: "r", service: "web", schedule: "@daily", timezone: "Nowhere/X", command: "x" })).error?.code).toBe("invalid_timezone");
    expect((await call(ctx, jobs.tools, "job_create", { name: "r", service: "web", every: "5m", request: "POST /x" })).error?.code).toBe("no_port");

    const args = { name: "report", service: "web", schedule: "0 8 * * *", timezone: "Europe/Berlin", command: "bun run report" };
    const a = await call(ctx, jobs.tools, "job_create", args);
    expect(a.status).toBe("ok");
    expect(a.created).toBe(true);
    const job = a.job as { id: string; next_run_at: string; timeout: string };
    expect(job.timeout).toBe("10m");
    expect(Date.parse(job.next_run_at)).toBeGreaterThan(Date.now());
    const b = await call(ctx, jobs.tools, "job_create", args);
    expect(b.unchanged).toBe(true);
    expect((b.job as { id: string }).id).toBe(job.id);
    const c = await call(ctx, jobs.tools, "job_create", { ...args, schedule: undefined, every: "1h", retries: 2 });
    expect(c.updated).toBe(true);
    const got = await call(ctx, jobs.tools, "job_get", { name: "report" });
    expect((got.job as { every: string; retries: number; schedule?: string }).every).toBe("1h");
    expect((got.job as { retries: number }).retries).toBe(2);
    expect((got.job as { schedule?: string }).schedule).toBeUndefined();
    expect(ctx.store.all("jobs")).toHaveLength(1);
    const list = await call(ctx, jobs.tools, "job_list", { service: "web" });
    expect((list.jobs as unknown[]).length).toBe(1);
  });

  test("command run: success, failure with retries, output logged, env and cwd passed", async () => {
    const { ctx, logs, exec } = makeCtx();
    addService(ctx, "web", { env: { FOO: "bar" } });
    const seen: { cwd?: string; env?: Record<string, string>; timeoutSecs?: number; command: string | string[] }[] = [];
    exec.fn = async (_s, command, o) => {
      seen.push({ ...o, command });
      return { exit_code: 0, signal: null, stdout: "hello from job\n", stderr: "", timed_out: false, duration_ms: 3 };
    };
    await call(ctx, jobs.tools, "job_create", { name: "hi", service: "web", every: "5m", command: "echo hi", timeout: "30s" });
    const ok = await call(ctx, jobs.tools, "job_run", { name: "hi", wait: true });
    expect(ok.status).toBe("ok");
    expect((ok.run as { status: string; output: string }).status).toBe("succeeded");
    expect((ok.run as { output: string }).output).toContain("hello from job");
    expect(seen[0]!.cwd).toBe("/srv/app");
    expect(seen[0]!.env!.FOO).toBe("bar");
    expect(seen[0]!.timeoutSecs).toBe(30);
    expect(logs.some((l) => l.kind === "job" && l.line === "hello from job")).toBe(true);

    let n = 0;
    exec.fn = async () => {
      n++;
      return n < 3
        ? { exit_code: 1, signal: null, stdout: "", stderr: `boom ${n}\n`, timed_out: false, duration_ms: 1 }
        : { exit_code: 0, signal: null, stdout: "third time\n", stderr: "", timed_out: false, duration_ms: 1 };
    };
    await call(ctx, jobs.tools, "job_create", { name: "flaky", service: "web", every: "5m", command: "flaky", retries: 2 });
    const r = await call(ctx, jobs.tools, "job_run", { name: "flaky", wait: true });
    expect(r.status).toBe("ok");
    expect((r.run as { attempt: number }).attempt).toBe(3);
    expect((r.run as { output: string }).output).toContain("boom 1");

    exec.fn = async () => ({ exit_code: 2, signal: null, stdout: "", stderr: "always\n", timed_out: false, duration_ms: 1 });
    await call(ctx, jobs.tools, "job_create", { name: "bad", service: "web", every: "5m", command: "bad", retries: 1 });
    const f = await call(ctx, jobs.tools, "job_run", { name: "bad", wait: true });
    expect(f.status).toBe("failed");
    expect(f.error?.code).toBe("job_failed");
    const runs = await call(ctx, jobs.tools, "job_runs", { name: "bad" });
    const rr = (runs.runs as { status: string; attempt: number; exit_code: number }[])[0]!;
    expect(rr.status).toBe("failed");
    expect(rr.attempt).toBe(2);
    expect(rr.exit_code).toBe(2);

    exec.fn = async () => ({ exit_code: null, signal: "SIGTERM", stdout: "", stderr: "", timed_out: true, duration_ms: 1 });
    await call(ctx, jobs.tools, "job_create", { name: "slow", service: "web", every: "5m", command: "sleep 99", timeout: "1s" });
    const s = await call(ctx, jobs.tools, "job_run", { name: "slow", wait: true });
    expect(s.error?.message).toContain("Timed out");
  });

  test("no overlap, run history capped, scheduler tick runs due jobs", async () => {
    const { ctx, exec } = makeCtx();
    addService(ctx, "web");
    let release!: () => void;
    let calls = 0;
    exec.fn = async () => {
      calls++;
      await new Promise<void>((r) => (release = r));
      return { exit_code: 0, signal: null, stdout: "", stderr: "", timed_out: false, duration_ms: 1 };
    };
    await call(ctx, jobs.tools, "job_create", { name: "long", service: "web", every: "1m", command: "long" });
    const job = ctx.store.find("jobs", "long")!;
    const first = await call(ctx, jobs.tools, "job_run", { name: "long" });
    expect(first.already_running).toBe(false);
    const second = await call(ctx, jobs.tools, "job_run", { name: "long" });
    expect(second.already_running).toBe(true);
    // Scheduler: make it due; tick must skip (running) and advance next_run_at
    ctx.store.patch("jobs", job.id, { next_run_at: new Date(Date.now() - 1000).toISOString() });
    const sched = jobs.createScheduler(() => ctx);
    await sched.tick();
    await Bun.sleep(5);
    expect(calls).toBe(1);
    expect(Date.parse(ctx.store.get("jobs", job.id)!.next_run_at!)).toBeGreaterThan(Date.now());
    release();
    await Bun.sleep(10);
    expect(jobs.isRunning(job.id)).toBe(false);

    exec.fn = async () => ({ exit_code: 0, signal: null, stdout: "tick\n", stderr: "", timed_out: false, duration_ms: 1 });
    ctx.store.patch("jobs", job.id, { next_run_at: new Date(Date.now() - 1000).toISOString() });
    await sched.tick();
    await Bun.sleep(20);
    const runs = ctx.store.all("jobRuns").filter((r) => r.job_id === job.id);
    expect(runs.some((r) => r.trigger === "schedule" && r.status === "succeeded")).toBe(true);

    // Paused jobs don't run on schedule
    await call(ctx, jobs.tools, "job_pause", { name: "long" });
    ctx.store.patch("jobs", job.id, { next_run_at: new Date(Date.now() - 1000).toISOString() });
    const before = ctx.store.all("jobRuns").length;
    await sched.tick();
    await Bun.sleep(10);
    expect(ctx.store.all("jobRuns").length).toBe(before);
    await call(ctx, jobs.tools, "job_resume", { name: "long" });

    // Cap at 100 runs
    for (let i = 0; i < 105; i++) await sched.runNow(job.id);
    expect(ctx.store.all("jobRuns").filter((r) => r.job_id === job.id).length).toBe(100);
    const limited = await call(ctx, jobs.tools, "job_runs", { name: "long", limit: 7 });
    expect((limited.runs as unknown[]).length).toBe(7);
    expect((await call(ctx, jobs.tools, "job_runs", { name: "long", limit: 101 })).status).toBe("needs_input");
    const del = await call(ctx, jobs.tools, "job_delete", { name: "long" });
    expect(del.deleted).toBe(true);
    expect(ctx.store.all("jobRuns").filter((r) => r.job_id === job.id).length).toBe(0);
  });

  test("request job hits the service with the job token", async () => {
    const { ctx } = makeCtx();
    const hits: { method: string; path: string; ample: string | null; outpost: string | null }[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        hits.push({ method: req.method, path: u.pathname, ample: req.headers.get("ample-job-token"), outpost: req.headers.get("outpost-job-token") });
        if (req.headers.get("ample-job-token") !== "tok-api") return new Response("forbidden", { status: 403 });
        return u.pathname === "/tasks/fail" ? new Response("nope", { status: 500 }) : new Response("done");
      },
    });
    try {
      addService(ctx, "api", { port: server.port! });
      await call(ctx, jobs.tools, "job_create", { name: "report", service: "api", every: "1h", request: "POST /tasks/report" });
      const ok = await call(ctx, jobs.tools, "job_run", { name: "report", wait: true });
      expect(ok.status).toBe("ok");
      expect((ok.run as { http_status: number; output: string }).http_status).toBe(200);
      expect((ok.run as { output: string }).output).toBe("done");
      expect(hits[0]).toEqual({ method: "POST", path: "/tasks/report", ample: "tok-api", outpost: "tok-api" });

      await call(ctx, jobs.tools, "job_create", { name: "fails", service: "api", every: "1h", request: "/tasks/fail", retries: 1 });
      const bad = await call(ctx, jobs.tools, "job_run", { name: "fails", wait: true });
      expect(bad.status).toBe("failed");
      expect(hits.filter((h) => h.path === "/tasks/fail").length).toBe(2);
    } finally {
      server.stop(true);
    }
  });
});

// ---------------------------------------------------------------- buckets

/** Independent SigV4 signer for the tests (written from the AWS spec, not shared with the module). */
function sign(opts: { method: string; url: string; headers: Record<string, string>; secret: string; accessKey: string; date: Date; region?: string; payload?: string; presignExpires?: number }) {
  const u = new URL(opts.url);
  const amzDate = opts.date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const region = opts.region ?? "outpost";
  const scope = `${day}/${region}/s3/aws4_request`;
  const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const headers: Record<string, string> = { host: u.host, ...Object.fromEntries(Object.entries(opts.headers).map(([k, v]) => [k.toLowerCase(), v])) };
  const query: [string, string][] = [...u.searchParams.entries()];
  const payloadHash = opts.presignExpires ? "UNSIGNED-PAYLOAD" : (headers["x-amz-content-sha256"] ??= createHash("sha256").update(opts.payload ?? "").digest("hex"));
  if (!opts.presignExpires) headers["x-amz-date"] = amzDate;
  const signed = Object.keys(headers).sort();
  if (opts.presignExpires) {
    query.push(["X-Amz-Algorithm", "AWS4-HMAC-SHA256"], ["X-Amz-Credential", `${opts.accessKey}/${scope}`], ["X-Amz-Date", amzDate], ["X-Amz-Expires", String(opts.presignExpires)], ["X-Amz-SignedHeaders", signed.join(";")]);
  }
  const cq = query.map(([k, v]) => [enc(k), enc(v)]).sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : a[1]! < b[1]! ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("&");
  const curi = u.pathname.split("/").map((s) => enc(decodeURIComponent(s))).join("/");
  const creq = [opts.method, curi, cq, signed.map((h) => `${h}:${headers[h]!.trim()}\n`).join(""), signed.join(";"), payloadHash].join("\n");
  const sts = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(creq).digest("hex")].join("\n");
  const h = (k: string | Buffer, d: string) => createHmac("sha256", k).update(d).digest();
  const key = h(h(h(h(`AWS4${opts.secret}`, day), region), "s3"), "aws4_request");
  const sig = createHmac("sha256", key).update(sts).digest("hex");
  if (opts.presignExpires) {
    const qs = [...query, ["X-Amz-Signature", sig]].map(([k, v]) => `${enc(k!)}=${enc(v!)}`).join("&");
    return { url: `${u.origin}${u.pathname}?${qs}`, headers: {} as Record<string, string> };
  }
  const { host: _h, ...rest } = headers;
  return { url: opts.url, headers: { ...rest, authorization: `AWS4-HMAC-SHA256 Credential=${opts.accessKey}/${scope}, SignedHeaders=${signed.join(";")}, Signature=${sig}` } };
}

describe("buckets", () => {
  test("AWS documented SigV4 vectors (GET object, presigned URL)", () => {
    const secret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const get = buckets.sigV4({
      method: "GET",
      path: "/test.txt",
      query: [],
      headers: { host: "examplebucket.s3.amazonaws.com", range: "bytes=0-9", "x-amz-content-sha256": empty, "x-amz-date": "20130524T000000Z" },
      signedHeaders: ["host", "range", "x-amz-content-sha256", "x-amz-date"],
      payloadHash: empty,
      amzDate: "20130524T000000Z",
      scope: "20130524/us-east-1/s3/aws4_request",
      secret,
    });
    expect(get.signature).toBe("f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
    const pre = buckets.sigV4({
      method: "GET",
      path: "/test.txt",
      query: [
        ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
        ["X-Amz-Credential", "AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request"],
        ["X-Amz-Date", "20130524T000000Z"],
        ["X-Amz-Expires", "86400"],
        ["X-Amz-SignedHeaders", "host"],
      ],
      headers: { host: "examplebucket.s3.amazonaws.com" },
      signedHeaders: ["host"],
      payloadHash: "UNSIGNED-PAYLOAD",
      amzDate: "20130524T000000Z",
      scope: "20130524/us-east-1/s3/aws4_request",
      secret,
    });
    expect(pre.signature).toBe("aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
  });

  test("create, put, get, list, credentials, publish, delete", async () => {
    const { ctx } = makeCtx();
    const c = await call(ctx, buckets.tools, "bucket_create", { name: "media" });
    expect(c.status).toBe("ok");
    const creds = c.credentials as { endpoint: string; access_key_id: string; path_style: boolean; region: string };
    expect(creds.endpoint).toBe("http://api.test/s3");
    expect(creds.path_style).toBe(true);
    expect(creds.region).toBe("outpost");
    expect((await call(ctx, buckets.tools, "bucket_create", { name: "media" })).created).toBe(false);

    expect((await call(ctx, buckets.tools, "bucket_put", { id: "media", key: "notes/a.txt", text: "hello" })).status).toBe("ok");
    expect((await call(ctx, buckets.tools, "bucket_put", { id: "media", key: "img/x.bin", data_base64: Buffer.from([1, 2, 3]).toString("base64"), content_type: "image/x-test" })).status).toBe("ok");
    expect((await call(ctx, buckets.tools, "bucket_put", { id: "media", key: "a.json", text: "{}" })).content_type).toBe("application/json");
    for (const key of ["../evil", "a/../../b", "/abs", ".meta/x", "a//b", "a\\b"]) {
      expect((await call(ctx, buckets.tools, "bucket_put", { id: "media", key, text: "x" })).error?.code).toBe("invalid_key");
    }
    expect((await call(ctx, buckets.tools, "bucket_put", { id: "media", key: "z", text: "x", data_base64: "eA==" })).error?.code).toBe("one_source");
    expect((await call(ctx, buckets.tools, "bucket_put", { id: "media", key: "z", source_url: "http://example.com/x" })).error?.code).toBe("invalid_source_url");

    const t = await call(ctx, buckets.tools, "bucket_get_object", { id: "media", key: "notes/a.txt" });
    expect(t.text).toBe("hello");
    const bin = await call(ctx, buckets.tools, "bucket_get_object", { id: "media", key: "img/x.bin" });
    expect(bin.data_base64).toBe("AQID");
    expect(bin.content_type).toBe("image/x-test");

    const l = await call(ctx, buckets.tools, "bucket_list_objects", { id: "media" });
    expect((l.objects as { key: string }[]).map((o) => o.key)).toEqual(["a.json", "img/x.bin", "notes/a.txt"]);
    const lp = await call(ctx, buckets.tools, "bucket_list_objects", { id: "media", prefix: "notes/" });
    expect((lp.objects as unknown[]).length).toBe(1);

    const g = await call(ctx, buckets.tools, "bucket_get", { id: "media" });
    expect((g.bucket as { usage_bytes: number; over_quota: boolean }).usage_bytes).toBe(5 + 3 + 2);
    expect((g.bucket as { over_quota: boolean }).over_quota).toBe(false);
    expect(((await call(ctx, buckets.tools, "bucket_list", {})).buckets as unknown[]).length).toBe(1);

    const p = await call(ctx, buckets.tools, "bucket_publish", { id: "media" });
    expect(p.public_url).toBe("https://apps.test/b/media/");
    const pub = await buckets.handlePublicBucket(ctx, new Request("https://apps.test/b/media/notes/a.txt"));
    expect(await pub!.text()).toBe("hello");
    expect((await buckets.handlePublicBucket(ctx, new Request("https://apps.test/b/media/.meta/a.json.meta.json")))!.status).toBe(404);

    expect((await call(ctx, buckets.tools, "bucket_delete", { id: "media" })).error?.code).toBe("confirmation_required");
    const dir = ctx.store.find("buckets", "media")!.dir;
    expect((await call(ctx, buckets.tools, "bucket_delete", { id: "media", yes: true })).deleted).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  test("S3: SigV4 header auth, put/get/head/list/delete, bad signatures", async () => {
    const { ctx } = makeCtx();
    const c = await call(ctx, buckets.tools, "bucket_create", { name: "s3b" });
    const { access_key_id: ak, secret_access_key: sk } = c.credentials as { access_key_id: string; secret_access_key: string };
    const s3 = async (method: string, path: string, body?: string, extra: Record<string, string> = {}, signOpts: Partial<Parameters<typeof sign>[0]> = {}) => {
      const url = `http://api.test${path}`;
      const s = sign({ method, url, headers: extra, secret: sk, accessKey: ak, date: new Date(), payload: body, ...signOpts });
      return buckets.handleS3(ctx, new Request(s.url, { method, headers: s.headers, body }));
    };

    const put = await s3("PUT", "/s3/s3b/docs/hello%20world.txt", "hi there", { "content-type": "text/plain" });
    expect(put.status).toBe(200);
    expect(put.headers.get("etag")).toBe(`"${createHash("md5").update("hi there").digest("hex")}"`);
    const unsignedPut = await s3("PUT", "/s3/s3b/u.txt", "unsigned", { "x-amz-content-sha256": "UNSIGNED-PAYLOAD" });
    expect(unsignedPut.status).toBe(200);

    const get = await s3("GET", "/s3/s3b/docs/hello%20world.txt");
    expect(get.status).toBe(200);
    expect(await get.text()).toBe("hi there");
    expect(get.headers.get("content-type")).toBe("text/plain");
    const range = await s3("GET", "/s3/s3b/docs/hello%20world.txt", undefined, { range: "bytes=0-1" });
    expect(range.status).toBe(206);
    expect(await range.text()).toBe("hi");
    const head = await s3("HEAD", "/s3/s3b/docs/hello%20world.txt");
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("8");
    expect((await s3("GET", "/s3/s3b/missing")).status).toBe(404);

    for (let i = 0; i < 5; i++) await s3("PUT", `/s3/s3b/many/k${i}`, `v${i}`);
    const list1 = await s3("GET", "/s3/s3b?list-type=2&prefix=many%2F&max-keys=2");
    const x1 = await list1.text();
    expect(x1).toContain("<KeyCount>2</KeyCount>");
    expect(x1).toContain("<IsTruncated>true</IsTruncated>");
    expect(x1).toContain("<Key>many/k0</Key>");
    const token = /<NextContinuationToken>([^<]+)</.exec(x1)![1]!;
    const list2 = await s3("GET", `/s3/s3b?list-type=2&prefix=many%2F&max-keys=10&continuation-token=${encodeURIComponent(token)}`);
    const x2 = await list2.text();
    expect(x2).toContain("<Key>many/k2</Key>");
    expect(x2).not.toContain("<Key>many/k1</Key>");
    expect(x2).toContain("<IsTruncated>false</IsTruncated>");
    const delim = await (await s3("GET", "/s3/s3b?list-type=2&delimiter=%2F")).text();
    expect(delim).toContain("<CommonPrefixes><Prefix>many/</Prefix></CommonPrefixes>");
    expect(delim).toContain("<Key>u.txt</Key>");

    const del = await s3("DELETE", "/s3/s3b/many/k0");
    expect(del.status).toBe(204);
    expect((await s3("GET", "/s3/s3b/many/k0")).status).toBe(404);

    // Wrong secret, wrong key, stale date, tampered payload, no auth
    expect((await s3("GET", "/s3/s3b/u.txt", undefined, {}, { secret: "nope" })).status).toBe(403);
    expect((await s3("GET", "/s3/s3b/u.txt", undefined, {}, { accessKey: "AKNOPE" })).status).toBe(403);
    const stale = await s3("GET", "/s3/s3b/u.txt", undefined, {}, { date: new Date(Date.now() - 3600_000) });
    expect(stale.status).toBe(403);
    expect(await stale.text()).toContain("RequestTimeTooSkewed");
    const s = sign({ method: "PUT", url: "http://api.test/s3/s3b/t.txt", headers: {}, secret: sk, accessKey: ak, date: new Date(), payload: "original" });
    const tampered = await buckets.handleS3(ctx, new Request(s.url, { method: "PUT", headers: s.headers, body: "changed" }));
    expect(tampered.status).toBe(400);
    expect(await tampered.text()).toContain("XAmzContentSHA256Mismatch");
    const anon = await buckets.handleS3(ctx, new Request("http://api.test/s3/s3b/u.txt"));
    expect(anon.status).toBe(403);
    expect((await buckets.handleS3(ctx, new Request("http://api.test/s3/nobucket/x"))).status).toBe(404);
    expect((await s3("POST", "/s3/s3b/big?uploads")).status).toBe(501);

    // aws-chunked unsigned trailer body
    const chunked = "5\r\nhello\r\n6\r\n world\r\n0\r\nx-amz-checksum-crc32:abc=\r\n\r\n";
    const cr = await s3("PUT", "/s3/s3b/chunked.txt", chunked, { "x-amz-content-sha256": "STREAMING-UNSIGNED-PAYLOAD-TRAILER", "content-encoding": "aws-chunked", "x-amz-decoded-content-length": "11" });
    expect(cr.status).toBe(200);
    expect(await (await s3("GET", "/s3/s3b/chunked.txt")).text()).toBe("hello world");
  });

  test("S3: presigned URLs", async () => {
    const { ctx } = makeCtx();
    const c = await call(ctx, buckets.tools, "bucket_create", { name: "pre" });
    const { access_key_id: ak, secret_access_key: sk } = c.credentials as { access_key_id: string; secret_access_key: string };
    const putUrl = sign({ method: "PUT", url: "http://api.test/s3/pre/up/file.txt", headers: {}, secret: sk, accessKey: ak, date: new Date(), presignExpires: 600 });
    const put = await buckets.handleS3(ctx, new Request(putUrl.url, { method: "PUT", body: "presigned body" }));
    expect(put.status).toBe(200);
    const getUrl = sign({ method: "GET", url: "http://api.test/s3/pre/up/file.txt", headers: {}, secret: sk, accessKey: ak, date: new Date(), presignExpires: 600 });
    const get = await buckets.handleS3(ctx, new Request(getUrl.url));
    expect(await get.text()).toBe("presigned body");
    // Tampered key or expired
    const bad = await buckets.handleS3(ctx, new Request(getUrl.url.replace("file.txt", "other.txt")));
    expect(bad.status).toBe(403);
    const old = sign({ method: "GET", url: "http://api.test/s3/pre/up/file.txt", headers: {}, secret: sk, accessKey: ak, date: new Date(Date.now() - 7200_000), presignExpires: 60 });
    const exp = await buckets.handleS3(ctx, new Request(old.url));
    expect(exp.status).toBe(403);
    expect(await exp.text()).toContain("expired");
  });

  test("quota: tool and S3 PUT refused past quota", async () => {
    const { ctx } = makeCtx();
    const c = await call(ctx, buckets.tools, "bucket_create", { name: "tiny", quota_mb: 1 });
    const { access_key_id: ak, secret_access_key: sk } = c.credentials as { access_key_id: string; secret_access_key: string };
    const big = Buffer.alloc(700 * 1024, 1).toString("base64");
    expect((await call(ctx, buckets.tools, "bucket_put", { id: "tiny", key: "a", data_base64: big })).status).toBe("ok");
    const over = await call(ctx, buckets.tools, "bucket_put", { id: "tiny", key: "b", data_base64: big });
    expect(over.status).toBe("failed");
    expect(over.error?.code).toBe("quota_exceeded");
    // Overwriting the same key with the same size fits
    expect((await call(ctx, buckets.tools, "bucket_put", { id: "tiny", key: "a", data_base64: big })).status).toBe("ok");
    const body = "x".repeat(400 * 1024);
    const s = sign({ method: "PUT", url: "http://api.test/s3/tiny/c", headers: {}, secret: sk, accessKey: ak, date: new Date(), payload: body });
    const r = await buckets.handleS3(ctx, new Request(s.url, { method: "PUT", headers: s.headers, body }));
    expect(r.status).toBe(403);
    expect(await r.text()).toContain("<Code>QuotaExceeded</Code>");
  });
});

// ---------------------------------------------------------------- databases

describe("databases", () => {
  test("sqlite default without docker; docker engines refused; delete refused while bound", async () => {
    const { ctx } = makeCtx();
    const orig = { ...databases.dockerDeps };
    databases.dockerDeps.which = () => null;
    try {
      const c = await call(ctx, databases.tools, "database_create", { name: "main" });
      expect(c.status).toBe("ok");
      const db = c.database as { engine: string; url: string; file_url: string; path: string };
      expect(db.engine).toBe("sqlite");
      expect(db.url).toBe(`sqlite://${db.path}`);
      expect(db.file_url).toBe(`file:${db.path}`);
      expect(db.path.endsWith("/databases/main/db.sqlite")).toBe(true);
      expect(existsSync(db.path)).toBe(true);
      expect((await call(ctx, databases.tools, "database_create", { name: "main", engine: "sqlite" })).created).toBe(false);
      expect((await call(ctx, databases.tools, "database_create", { name: "main", engine: "postgres" })).error?.code).toBe("name_taken");
      const pg = await call(ctx, databases.tools, "database_create", { name: "pg", engine: "postgres" });
      expect(pg.status).toBe("needs_input");
      expect(pg.error?.code).toBe("docker_missing");

      addService(ctx, "web", { env: { DATABASE_URL: db.url } });
      const refused = await call(ctx, databases.tools, "database_delete", { id: "main", yes: true });
      expect(refused.error?.code).toBe("database_bound");
      expect((refused.error?.details as { bound_to: string[] }).bound_to).toEqual(["dep_web"]);
      ctx.store.patch("services", "dep_web", { env: {} });
      const now = ctx.now();
      ctx.store.put("apps", { id: "app_1", name: "web", workspace_id: "ws", service_id: "dep_web", server_id: "srv_test", releases: [], options: {}, databases: { DATABASE_URL: "main" }, created_at: now, updated_at: now });
      expect((await call(ctx, databases.tools, "database_delete", { id: "main", yes: true })).error?.code).toBe("database_bound");
      ctx.store.delete("apps", "app_1");
      expect((await call(ctx, databases.tools, "database_delete", { id: "main" })).error?.code).toBe("confirmation_required");
      const del = await call(ctx, databases.tools, "database_delete", { id: "main", yes: true });
      expect(del.deleted).toBe(true);
      expect(existsSync(db.path)).toBe(false);
      expect(((await call(ctx, databases.tools, "database_list", {})).databases as unknown[]).length).toBe(0);
    } finally {
      Object.assign(databases.dockerDeps, orig);
    }
  });

  test("docker engines: argv builder and injected runner", async () => {
    const argv = databases.dockerRunArgv({ engine: "postgres", name: "main-db", password: "pw", hostPort: 25432, dataDir: "/h/databases/main-db", memory: "1g" });
    expect(argv.slice(0, 9)).toEqual(["docker", "run", "-d", "--name", "outpost-db-main-db", "--restart", "unless-stopped", "-p", "127.0.0.1:25432:5432"]);
    expect(argv).toContain("/h/databases/main-db:/var/lib/postgresql/data");
    expect(argv).toContain("POSTGRES_PASSWORD=pw");
    expect(argv).toContain("POSTGRES_DB=main_db");
    expect(argv.at(-1)).toBe("postgres:16-alpine");
    const redis = databases.dockerRunArgv({ engine: "redis", name: "cache", password: "pw", hostPort: 26379, dataDir: "/d" });
    expect(redis.slice(-5)).toEqual(["redis-server", "--requirepass", "pw", "--appendonly", "yes"]);

    const { ctx } = makeCtx();
    const orig = { ...databases.dockerDeps };
    const ran: string[][] = [];
    databases.dockerDeps.which = () => "/usr/bin/docker";
    databases.dockerDeps.run = async (a) => {
      ran.push(a);
      return { code: 0, stdout: "abc123\n", stderr: "" };
    };
    try {
      const c = await call(ctx, databases.tools, "database_create", { name: "cache", engine: "redis" });
      expect(c.status).toBe("ok");
      const db = c.database as { url: string; state: string; container: string };
      expect(db.state).toBe("ready");
      expect(db.container).toBe("outpost-db-cache");
      expect(db.url).toMatch(/^redis:\/\/default:[A-Za-z0-9]+@127\.0\.0\.1:30000\/0$/);
      expect(ran.some((a) => a[1] === "run" && a.includes("redis:7-alpine"))).toBe(true);
      // default engine with docker present is postgres
      const d2 = await call(ctx, databases.tools, "database_create", { name: "pgdefault" });
      expect((d2.database as { engine: string; url: string }).engine).toBe("postgres");
      expect((d2.database as { url: string }).url).toMatch(/^postgres:\/\/outpost:[^@]+@127\.0\.0\.1:\d+\/pgdefault$/);
      databases.dockerDeps.run = async (a) => {
        ran.push(a);
        return a[1] === "run" ? { code: 125, stdout: "", stderr: "port is already allocated" } : { code: 0, stdout: "", stderr: "" };
      };
      const f = await call(ctx, databases.tools, "database_create", { name: "broken", engine: "mysql" });
      expect(f.status).toBe("failed");
      expect(ctx.store.find("databases", "broken")!.state).toBe("failed");
      const del = await call(ctx, databases.tools, "database_delete", { id: "cache", yes: true });
      expect(del.deleted).toBe(true);
      expect(ran.at(-1)).toEqual(["docker", "rm", "-f", "outpost-db-cache"]);
    } finally {
      Object.assign(databases.dockerDeps, orig);
    }
  });
});

// ---------------------------------------------------------------- email

describe("email", () => {
  test("enable sets env, status explains, test capture, idempotency, templates, API", async () => {
    delete process.env.OUTPOST_EMAIL_DOMAIN;
    const { ctx } = makeCtx();
    addService(ctx, "shop", { env: { KEEP: "1" } });
    expect((await call(ctx, email.tools, "email_send", { app: "shop", to: ["a@example.com"], subject: "s", text: "t" })).error?.code).toBe("email_not_enabled");

    const en = await call(ctx, email.tools, "email_enable", { app: "shop", sender: "hello", display_name: "Shop", reply_to: "owner@example.com" });
    expect(en.status).toBe("ok");
    expect(en.enabled).toBe(true);
    expect(en.can_send).toBe(false);
    expect(en.blocked_by).toBe("resend_api_key_missing");
    expect(typeof en.next_action).toBe("string");
    const env = ctx.store.get("services", "dep_shop")!.env;
    expect(env.KEEP).toBe("1");
    expect(env.OUTPOST_EMAIL_URL).toBe("http://api.test/v1/email/send");
    expect(env.AMPLE_EMAIL_URL).toBe(env.OUTPOST_EMAIL_URL!);
    expect(env.OUTPOST_EMAIL_TOKEN).toMatch(/^oe_/);
    expect(env.AMPLE_EMAIL_TOKEN).toBe(env.OUTPOST_EMAIL_TOKEN!);
    expect(env.OUTPOST_EMAIL_FROM).toBe("Shop <hello@localhost>");
    const st = await call(ctx, email.tools, "email_status", { app: "shop" });
    expect((st.credential as { in_service_env: boolean }).in_service_env).toBe(true);

    const args = { app: "shop", to: ["buyer@example.com"], subject: "Hi", text: "Hello", idempotency_key: "order-1" };
    const s1 = await call(ctx, email.tools, "email_send", args);
    expect(s1.status).toBe("ok");
    expect(s1.email_status).toBe("captured");
    expect(s1.delivered).toBe(false);
    const s2 = await call(ctx, email.tools, "email_send", args);
    expect(s2.replayed).toBe(true);
    expect(s2.id).toBe(s1.id);
    const s3 = await call(ctx, email.tools, "email_send", { ...args, text: "Different" });
    expect(s3.error?.code).toBe("idempotency_conflict");
    const got = await call(ctx, email.tools, "email_get", { id: s1.id as string });
    expect((got.email as { text: string; status: string }).text).toBe("Hello");
    expect((got.email as { status: string }).status).toBe("captured");
    expect((await call(ctx, email.tools, "email_send", { app: "shop", to: ["x@example.com"], text: "no subject" })).error?.code).toBe("subject_required");

    // templates
    const save = await call(ctx, email.tools, "email_template", {
      app: "shop", action: "save", slug: "welcome", subject: "Welcome, {{name}}",
      mjml: "<mjml><mj-body><mj-text>Hi {{name}} {{{raw}}}</mj-text></mj-body></mjml>",
      variables_schema: JSON.stringify([{ name: "name", type: "string", required: true }]),
    });
    expect(save.status).toBe("ok");
    expect((await call(ctx, email.tools, "email_send", { app: "shop", to: ["x@example.com"], template: "welcome", variables: { name: "A" }, test: true })).error?.code).toBe("template_unpublished");
    const pv = await call(ctx, email.tools, "email_preview", { app: "shop", template: "welcome", draft: true, variables: '{"name":"<Al>","raw":"<b>x</b>"}' });
    expect(pv.status).toBe("ok");
    expect(pv.preview_html).toBe("<mjml><mj-body><mj-text>Hi &lt;Al&gt; <b>x</b></mj-text></mj-body></mjml>");
    expect((await call(ctx, email.tools, "email_template", { app: "shop", action: "publish", slug: "welcome" })).status).toBe("ok");
    expect((await call(ctx, email.tools, "email_send", { app: "shop", to: ["x@example.com"], template: "welcome", test: true })).error?.code).toBe("missing_variables");
    const ts = await call(ctx, email.tools, "email_send", { app: "shop", to: ["x@example.com"], template: "welcome", variables: { name: "Bo" }, test: true });
    expect(ts.subject).toBe("Welcome, Bo");
    expect(((await call(ctx, email.tools, "email_template", { app: "shop", action: "list" })).templates as unknown[]).length).toBe(1);

    // HTTP API with the app's token
    const token = ctx.store.get("services", "dep_shop")!.env.OUTPOST_EMAIL_TOKEN!;
    const post = (auth: string, body: unknown) => email.handleEmailApi(ctx, new Request("http://api.test/v1/email/send", { method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body: JSON.stringify(body) }));
    expect((await post("Bearer wrong", { to: ["a@example.com"], subject: "s", text: "t" })).status).toBe(401);
    const ok = await post(`Bearer ${token}`, { to: ["a@example.com"], subject: "s", text: "t", idempotency_key: "api-1" });
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as { status: string; email_status: string; id: string };
    expect(okBody.email_status).toBe("captured");
    const again = (await (await post(`Bearer ${token}`, { to: ["a@example.com"], subject: "s", text: "t", idempotency_key: "api-1" })).json()) as { id: string; replayed: boolean };
    expect(again.id).toBe(okBody.id);
    expect((await post(`Bearer ${token}`, { to: ["a@example.com"], subject: "s2", text: "t", idempotency_key: "api-1" })).status).toBe(409);
    expect((await post(`Bearer ${token}`, { to: [] })).status).toBe(400);

    // disable revokes
    const dis = await call(ctx, email.tools, "email_disable", { app: "shop" });
    expect(dis.enabled).toBe(false);
    expect(ctx.store.get("services", "dep_shop")!.env.OUTPOST_EMAIL_TOKEN).toBeUndefined();
    expect((await post(`Bearer ${token}`, { to: ["a@example.com"], subject: "s", text: "t" })).status).toBe(401);
  });
});
