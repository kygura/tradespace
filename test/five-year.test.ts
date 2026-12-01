import { describe, expect, test } from "bun:test";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { GATE_LOG_KEY, LOG_MAX, diffReads, readGateLog, recordGate, toLogged } from "../src/five-year/gate-log.ts";
import { planSpec } from "../src/five-year/spec.ts";
import type { GatePhase, GateState, MacroGate } from "../src/macro.ts";
import { readQueue } from "../src/watch/queue.ts";

const KEYS = ["fed", "real", "liquidity", "dollar", "global", "credit", "equity"];
const DAY = 86_400_000;
const T0 = Date.parse("2026-12-06T12:10:00Z");

function gate(states: GateState[], conf: GateState[] = ["closed", "closed"], phase: GatePhase = 1, date = "2026-12-06"): MacroGate {
  const conditions = KEYS.map((key, i) => ({ key, name: key, state: states[i] ?? "closed", tests: [{ ok: states[i] === "open", text: `${key} test` }] }));
  const confirmations = ["etf", "stables"].map((key, i) => ({ key, name: key, state: conf[i] ?? "closed", tests: [] }));
  const open = conditions.filter((c) => c.state === "open").length;
  const of = conditions.filter((c) => c.state !== "n/a").length;
  const partly = conditions.filter((c) => c.state === "partly").length;
  const confirmed = confirmations.every((c) => c.state === "open");
  return { date, conditions, confirmations, open, of, partly, phase, history: [{ date, open, of, partly, confirmed }] };
}
const closed = (): GateState[] => KEYS.map(() => "closed");

describe("five-year gate log", () => {
  test("diff: a flip, a crossing and a phase change; n/a is never a flip", () => {
    const a = toLogged(gate(["closed", "closed", "partly", "closed", "closed", "closed", "closed"]), "x");
    const b = toLogged(gate(["open", "open", "open", "closed", "n/a", "closed", "closed"], ["open", "closed"], 2), "y");
    const kinds = diffReads(a, b).map((c) => `${c.kind}:${c.key}:${c.from}>${c.to}`);
    expect(kinds).toEqual(["condition:fed:closed>open", "condition:real:closed>open", "condition:liquidity:partly>open", "confirmation:etf:closed>open", "crossing:ramp_line:0/7>3/7", "phase:phase:1>2"]);
    expect(diffReads(a, a)).toEqual([]);
  });

  test("the first read is a baseline: stored, no alert", async () => {
    const kv = new MemoryKv();
    const r = await recordGate({ kv, now: T0, gate: gate(closed()) });
    expect(r.status).toBe("recorded");
    if (r.status === "recorded") expect(r).toMatchObject({ baseline: true, changes: [], alerted: false });
    expect((await readGateLog(kv)).reads).toHaveLength(1);
    expect((await readQueue(kv)).queue.items).toHaveLength(0);
  });

  test("runs once a week: a second run inside the week is skipped unless forced", async () => {
    const kv = new MemoryKv();
    await recordGate({ kv, now: T0, gate: gate(closed()) });
    expect((await recordGate({ kv, now: T0 + 3 * DAY, gate: gate(closed()) })).status).toBe("skipped");
    expect((await recordGate({ kv, now: T0 + 3 * DAY, gate: gate(closed()), force: true })).status).toBe("recorded");
    expect((await recordGate({ kv, now: T0 + 10 * DAY, gate: gate(closed()) })).status).toBe("recorded");
  });

  test("every two weeks with GATE_EVERY_WEEKS=2", async () => {
    const kv = new MemoryKv();
    const env = { GATE_EVERY_WEEKS: "2" };
    await recordGate({ kv, env, now: T0, gate: gate(closed()) });
    expect((await recordGate({ kv, env, now: T0 + 7 * DAY, gate: gate(closed()) })).status).toBe("skipped");
    expect((await recordGate({ kv, env, now: T0 + 14 * DAY, gate: gate(closed()) })).status).toBe("recorded");
  });

  test("no change, no message; a flip queues one gate_change desk event", async () => {
    const kv = new MemoryKv();
    await recordGate({ kv, now: T0, gate: gate(closed()) });
    const same = await recordGate({ kv, now: T0 + 7 * DAY, gate: gate(closed(), undefined, 1, "2026-12-13") });
    expect(same.status === "recorded" && same.alerted).toBe(false);
    const s = closed();
    s[3] = "open";
    const flip = await recordGate({ kv, now: T0 + 14 * DAY, gate: gate(s, undefined, 1, "2026-12-20") });
    expect(flip.status === "recorded" && flip.alerted).toBe(true);
    const items = (await readQueue(kv)).queue.items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "gate_change", severity: "medium", coin: "", id: "2026-12-20-gate_change" });
    expect(items[0]!.text).toContain("dollar closed to open");
  });

  test("a phase change is high", async () => {
    const kv = new MemoryKv();
    await recordGate({ kv, now: T0, gate: gate(closed()) });
    await recordGate({ kv, now: T0 + 7 * DAY, gate: gate(["open", "open", "open", "closed", "closed", "closed", "closed"], undefined, 2, "2026-12-13") });
    const item = (await readQueue(kv)).queue.items[0]!;
    expect(item.severity).toBe("high");
    expect(item.text).toContain("phase 1 to 2");
  });

  test("a run with most sources down stores nothing", async () => {
    const kv = new MemoryKv();
    const r = await recordGate({ kv, now: T0, gate: gate(["n/a", "n/a", "n/a", "n/a", "closed", "closed", "closed"]) });
    expect(r.status).toBe("degraded");
    expect((await readGateLog(kv)).reads).toHaveLength(0);
    expect((await readGateLog(kv)).lastStatus).toContain("degraded");
  });

  test("the log is capped", async () => {
    const kv = new MemoryKv();
    const read = toLogged(gate(closed()), new Date(T0).toISOString());
    await kv.set(GATE_LOG_KEY, { reads: Array(LOG_MAX).fill(read), lastRunAt: null, lastStatus: null });
    await recordGate({ kv, now: T0 + 8 * DAY, gate: gate(closed()) });
    expect((await readGateLog(kv)).reads).toHaveLength(LOG_MAX);
  });
});

describe("five-year plan spec", () => {
  test("phases follow MACRO.gate and the plan line matches the doc", () => {
    const p = planSpec();
    expect(p.phases.map((x) => x.phase)).toEqual([1, 2, 3, 4]);
    expect(p.phases[0]!.rule).toBe("0-2 of 7 open");
    const line = p.dryPowder.rows.find((r) => r.ramp === "full" && r.returnPa === 0.25)!;
    // docs/five-year-plan.md: $45K / $120K / $220K, $122K weighted.
    expect(line.atStart.map((v) => Math.round(v / 1000))).toEqual([45, 120, 220]);
    expect(Math.round(line.weighted / 1000)).toBe(122);
  });
});

describe("five-year routes", () => {
  const down = (async () => new Response("down", { status: 503 })) as unknown as typeof fetch;

  test("the cron needs CRON_SECRET and records", async () => {
    const kv = new MemoryKv();
    const app = createApp({ env: { JOURNAL_PASSWORD: "pw", CRON_SECRET: "s" }, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), fiveYear: { now: T0, gate: gate(closed()) } });
    expect((await app(new Request("http://x/api/cron/gate"))).status).toBe(401);
    const res = await app(new Request("http://x/api/cron/gate", { headers: { authorization: "Bearer s" } }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("recorded");
  });

  test("the page's read and the agent read serve the plan and the log", async () => {
    const kv = new MemoryKv();
    await recordGate({ kv, now: T0, gate: gate(closed()) });
    const KEY = "k".repeat(40);
    const app = createApp({ env: { THESIS_AGENT_KEY: KEY }, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), fiveYear: { fetch: down, now: T0 }, agent: { editor: null, fetch: down, now: () => T0 } });
    const page = (await (await app(new Request("http://x/api/five-year"))).json()) as { plan: { phases: unknown[] }; log: unknown[] };
    expect(page.plan.phases).toHaveLength(4);
    expect(page.log).toHaveLength(1);
    const res = await app(new Request("http://x/api/v1/five-year", { headers: { authorization: `Bearer ${KEY}` } }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { log: unknown[] }).log).toHaveLength(1);
  });
});
