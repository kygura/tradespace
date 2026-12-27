import { describe, expect, test } from "bun:test";
import type { BetaMessage, BetaMessageStreamParams } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import type { CoinSnapshot } from "../src/watch/types.ts";
import type { Tape } from "../src/thesis/checks.ts";
import type { GatePhase, GateState, MacroGate } from "../src/macro.ts";
import { readQueue } from "../src/watch/queue.ts";
import { applyRevision, emptyGoal } from "../src/goals/apply.ts";
import { GoalInputError, parseRevision, type GoalDoc } from "../src/goals/contract.ts";
import { goalService, dueNodes } from "../src/goals/service.ts";
import { goalsPass, recheckDoc } from "../src/goals/recheck.ts";
import { retireOrders } from "../src/goals/retire.ts";
import { GATE_LOG_KEY, LOG_MAX, diffReads, readGateLog, recordGate, toLogged } from "../src/goals/gate-log.ts";
import { REVISE_TOOL_NAME, goalChat } from "../src/goals/chat.ts";

const T0 = Date.parse("2026-12-06T12:10:00Z");
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const KEYS = ["fed", "real", "liquidity", "dollar", "global", "credit", "equity"];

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

function snap(coin: string, mark: number, now: number, hl = 1): CoinSnapshot {
  return {
    coin, t: iso(now), mark,
    chg: { m15: 0, h1: 0, h4: 0, h24: 0 }, atrPct: { h1: 1, d1: 3 }, z: { m15: 0, h1: 0 },
    funding: { hl, binance: null, bybit: null, okx: null, spread: null },
    oi: { hlCoins: 1, hlUsd: 100, hl: { h1: null, h4: null, h24: null }, cex: null, h1: 0, h4: 0, h24: 0 },
    longShort: { binanceAccounts: null, binanceTop: null, bybitAccounts: null }, takerBuyPct: { h1: null, h4: null },
    liq: null, clusters: { estimated: null }, zones: [], sweeps: [], levelSweep: null,
  } as CoinSnapshot;
}
const btc = (mark: number, now = T0, hl = 1): Tape => ({ now, coins: { BTC: { snapshot: snap("BTC", mark, now, hl), bars1h: [], oiRing: [], liq: null } } });

function msg(content: unknown[], stop_reason = "end_turn"): BetaMessage {
  return { id: "m", type: "message", role: "assistant", model: "claude-test", content, stop_reason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } as unknown as BetaMessage;
}
const toolUse = (id: string, input: unknown) => msg([{ type: "tool_use", id, name: REVISE_TOOL_NAME, input }], "tool_use");
const text = (t: string) => msg([{ type: "text", text: t }]);
function stub(...replies: BetaMessage[]) {
  const calls: BetaMessageStreamParams[] = [];
  return {
    calls,
    call: async (p: BetaMessageStreamParams) => {
      calls.push(structuredClone(p));
      const r = replies.shift();
      if (!r) throw new Error("no more replies");
      return r;
    },
  };
}

const blank = (): GoalDoc => emptyGoal("g", "Goal", "", iso(T0));
const rev = (doc: GoalDoc, ops: unknown[]) => applyRevision(doc, parseRevision({ reason: "test", ops }), "operator", iso(T0));

describe("goal contract and revisions", () => {
  test("refs, thesis_ref, gate checks", () => {
    const { doc, changes } = rev(blank(), [
      { op: "add_node", ref: "top", kind: "objective", horizon: "long", title: "End state" },
      { op: "add_node", ref: "t", parent: "top", kind: "thesis", horizon: "short", title: "Bottom", thesis_ref: "asset:BTC", checks: [{ text: "BTC funding negative", check: { kind: "funding_sign", asset: "BTC", sign: "negative" } }] },
      { op: "add_node", parent: "top", kind: "milestone", horizon: "long", title: "Deploy", checks: [{ text: "gate 5+", check: { kind: "gate_open", op: ">=", count: 5 } }] },
    ]);
    expect(doc.nodes.map((n) => n.id)).toEqual(["n1", "n2", "n3"]);
    expect(doc.nodes[1]).toMatchObject({ parent: "n1", thesisRef: "asset:BTC", cadence: "weekly" });
    expect(doc.nodes[2]!.checks[0]).toMatchObject({ id: "c1", state: "unknown", check: { kind: "gate_open", count: 5 } });
    expect(doc.goal.headRev).toBe(1);
    expect(changes.length).toBe(3);
    expect(() => parseRevision({ reason: "x", ops: [{ op: "add_node", kind: "thesis", horizon: "short", title: "t", checks: [{ text: "g", check: { kind: "gate_phase", phase: 9 } }] }] })).toThrow(GoalInputError);
  });

  test("an order or a price check is refused, and the answer names the inbox", () => {
    const proposal = { asset: "BTC", side: "short", timeframe: "4h", entry: "100", stop: 110, targets: [90] };
    const level = { kind: "price_vs_level", asset: "BTC", op: "<", level: 100 };
    for (const op of [
      { op: "add_node", kind: "proposal", horizon: "short", title: "t", proposal },
      { op: "add_node", kind: "thesis", horizon: "short", title: "t", proposal },
      { op: "add_node", kind: "thesis", horizon: "short", title: "t", checks: [{ text: "x", check: level }] },
      { op: "update_node", node: "n1", proposal },
      { op: "update_node", node: "n1", kind: "proposal" },
      { op: "add_check", node: "n1", text: "x", check: level },
      { op: "add_check", node: "n1", text: "x", check: { ...level, kind: "price_held", window_h: 4 } },
    ]) expect(() => parseRevision({ reason: "x", ops: [op] })).toThrow(/inbox/);
  });

  test("all or none; no parent cycles; removing a node removes what is under it", () => {
    const { doc } = rev(blank(), [
      { op: "add_node", ref: "a", kind: "objective", horizon: "long", title: "A" },
      { op: "add_node", ref: "b", parent: "a", kind: "milestone", horizon: "mid", title: "B" },
      { op: "add_node", parent: "b", kind: "action", horizon: "short", title: "C" },
    ]);
    expect(() => rev(doc, [{ op: "update_node", node: "n1", parent: "n3" }])).toThrow(GoalInputError);
    expect(() => rev(doc, [{ op: "update_node", node: "n1", title: "ok" }, { op: "remove_node", node: "n9" }])).toThrow(GoalInputError);
    expect(doc.nodes[0]!.title).toBe("A");
    const out = rev(doc, [{ op: "remove_node", node: "n2" }]).doc;
    expect(out.nodes.map((n) => n.id)).toEqual(["n1"]);
  });

  test("options: set and choose one", () => {
    const { doc } = rev(blank(), [{ op: "add_node", kind: "milestone", horizon: "mid", title: "Fund", options: ["Cheap", "Room"] }]);
    const out = rev(doc, [{ op: "choose_option", node: "n1", option: "o2" }]).doc;
    expect(out.nodes[0]!.options.map((o) => o.chosen)).toEqual([false, true]);
  });
});

/** A goal as stored before 27 Dec 2026: a thesis with a price check beside another check, and an order. Made-up levels. */
function oldGoal(): GoalDoc {
  const { doc } = rev(blank(), [
    { op: "add_node", kind: "thesis", horizon: "short", title: "My words, 100 is the low", body: "Stays as written.", checks: [{ text: "phase 3", check: { kind: "gate_phase", phase: 3 } }] },
    { op: "add_node", parent: "n1", kind: "thesis", horizon: "short", title: "Short the rally" },
  ]);
  const check = (id: string, op: "<" | ">") => ({ id, text: `BTC ${op} 100`, check: { kind: "price_vs_level" as const, asset: "BTC", op, level: 100 }, state: "false" as const, value: 90, source: "tape", checkedAt: iso(T0), changedAt: null });
  doc.nodes[0]!.checks.push(check("c2", "<"));
  Object.assign(doc.nodes[1]!, { kind: "proposal", cadence: "tick", checks: [check("c1", ">")], proposal: { asset: "BTC", side: "short", timeframe: "4h", entry: "100 to 110", stop: 115, targets: [80], size: "", expires: null } });
  return doc;
}

describe("goals hold no orders", () => {
  test("a stored order and its price checks are retired once, kept as dated history, his words untouched", async () => {
    const old = oldGoal();
    const d = retireOrders(old, iso(T0))!;
    expect(d.nodes[1]).toMatchObject({ status: "dropped", proposal: null, checks: [], title: "Short the rally", retired: [{ at: iso(T0), status: "active", proposal: old.nodes[1]!.proposal, checks: old.nodes[1]!.checks }] });
    expect(d.nodes[0]).toMatchObject({ status: "active", title: old.nodes[0]!.title, body: old.nodes[0]!.body, retired: [{ proposal: null, checks: [old.nodes[0]!.checks[1]] }] });
    expect(d.nodes[0]!.checks.map((c) => c.id)).toEqual(["c1"]);
    expect(d.revisions[0]).toMatchObject({ rev: old.goal.headRev + 1, author: "system" });
    expect(d.revisions.slice(1)).toEqual(old.revisions);
    expect(retireOrders(d, iso(T0 + DAY))).toBeNull();
  });

  test("the goals pass does it on the stored goal, alerts on none of it, and writes nothing the second time", async () => {
    const kv = new MemoryKv();
    const goals = goalService(kv, () => T0);
    await goals.create({ title: "Old" }, "operator", "g");
    await goals.store.mutate("g", () => ({ doc: oldGoal(), value: true }));
    // The price is past the old check: before, this was a flip on an order.
    expect(await goalsPass({ kv, now: T0, sources: { tape: btc(120) } })).toMatchObject({ written: 1, flips: 0, alerts: 0 });
    expect((await goals.read("g")).nodes[1]!.retired).toHaveLength(1);
    expect((await goalsPass({ kv, now: T0 + 60_000, sources: { tape: btc(120) } })).written).toBe(0);
    // A retired node can still be edited, and a review of it is never due.
    await goals.revise("g", { reason: "x", ops: [{ op: "update_node", node: "n2", body: "why" }] }, "operator");
    expect(dueNodes(await goals.read("g"), T0 + 400 * DAY).map((n) => n.id)).toEqual(["n1"]);
  });
});

describe("live checks", () => {
  async function setup() {
    const kv = new MemoryKv();
    const goals = goalService(kv, () => T0);
    await goals.create({ title: "Test goal" }, "operator", "tg");
    await goals.revise(
      "tg",
      {
        reason: "setup",
        ops: [
          { op: "add_node", ref: "t", kind: "thesis", horizon: "short", title: "Bottom", cadence: "daily", checks: [{ text: "BTC funding positive", check: { kind: "funding_sign", asset: "BTC", sign: "positive" } }] },
          { op: "add_node", kind: "milestone", horizon: "long", title: "Deploy", cadence: "weekly", checks: [{ text: "phase 3", check: { kind: "gate_phase", phase: 3 } }] },
        ],
      },
      "operator",
    );
    return { kv, goals };
  }

  test("the first read is a baseline; unknown never alerts; a flip queues one event", async () => {
    const { kv } = await setup();
    const first = await goalsPass({ kv, now: T0, sources: { tape: btc(60000) } });
    expect(first).toMatchObject({ goals: 1, written: 1, flips: 0, alerts: 0 });
    // No tape for BTC: unknown, no flip.
    const gone = await goalsPass({ kv, now: T0 + 15 * 60_000, sources: { tape: { now: T0, coins: {} } } });
    expect(gone.flips).toBe(0);
    await goalsPass({ kv, now: T0 + 30 * 60_000, sources: { tape: btc(60000) } });
    const flip = await goalsPass({ kv, now: T0 + 45 * 60_000, sources: { tape: btc(60000, T0, -1) } });
    expect(flip.flips).toBe(1);
    const items = (await readQueue(kv)).queue.items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "goal_check", severity: "medium" });
    expect(items[0]!.text).toContain("now false");
  });

  test("gate checks read the gate; the tape pass leaves them alone", async () => {
    const { kv, goals } = await setup();
    const g = (await goals.read("tg")).nodes.find((n) => n.title === "Deploy")!;
    expect(recheckDoc(await goals.read("tg"), { tape: btc(60000) }, T0).doc!.nodes.find((n) => n.id === g.id)!.checks[0]!.state).toBe("unknown");
    await goalsPass({ kv, now: T0, sources: { gate: gate(closed()) } });
    const r = await goalsPass({ kv, now: T0 + DAY, sources: { gate: gate(closed(), undefined, 3) } });
    expect(r.flips).toBe(1);
    expect((await readQueue(kv)).queue.items[0]).toMatchObject({ kind: "goal_check", severity: "medium" });
  });

  test("due reviews queue one goal_review a day; a review op clears it", async () => {
    const { kv, goals } = await setup();
    // New nodes are due one cycle after they are made: the daily thesis tomorrow, the weekly milestone in a week.
    expect(dueNodes(await goals.read("tg"), T0)).toEqual([]);
    const T1 = T0 + 2 * DAY;
    expect(dueNodes(await goals.read("tg"), T1).map((n) => n.title)).toEqual(["Bottom"]);
    const r = await goalsPass({ kv, now: T1, sources: {}, reviews: true });
    expect(r.reviews).toBe(1);
    expect((await goalsPass({ kv, now: T1 + 60_000, sources: {}, reviews: true })).reviews).toBe(0);
    const item = (await readQueue(kv)).queue.items.find((i) => i.kind === "goal_review")!;
    expect(item.severity).toBe("low");
    const due = dueNodes(await goals.read("tg"), T1);
    const later = goalService(kv, () => T1);
    await later.revise("tg", { reason: "reviewed", ops: due.map((n) => ({ op: "review", node: n.id, note: "fine" })) }, "agent");
    expect(dueNodes(await goals.read("tg"), T1 + 60_000)).toEqual([]);
  });
});

describe("talking to a goal", () => {
  test("Claude answers and revises the tree in the same turn; a bad op goes back as an error", async () => {
    const kv = new MemoryKv();
    const goals = goalService(kv, () => T0);
    await goals.create({ title: "Test goal" }, "operator", "tg");
    const s = stub(
      toolUse("c1", { reason: "bad", ops: [{ op: "remove_node", node: "n9" }] }),
      toolUse("c2", { reason: "He is bearish on SOL", ops: [{ op: "add_node", kind: "thesis", horizon: "short", title: "SOL is weak against BTC" }] }),
      text("Added the SOL thesis."),
    );
    const out = await goalChat("tg", "I am bearish on SOL", { goals, call: s.call, model: "m", now: () => T0, gate: async () => gate(closed()) });
    expect(out.reply).toBe("Added the SOL thesis.");
    expect(out.goal.nodes).toHaveLength(1);
    expect(out.changes.length).toBe(1);
    const err = (s.calls[1]!.messages.at(-1)!.content as { is_error: boolean }[])[0]!;
    expect(err.is_error).toBe(true);
    expect(String(s.calls[0]!.messages[0]!.content)).toContain("[macro gate, live]");
    const chat = await goals.chat("tg");
    expect(chat.map((t) => t.role)).toEqual(["user", "assistant"]);
    expect(chat[1]!.changes).toHaveLength(1);
    expect((await goals.read("tg")).revisions[0]!.author).toBe("agent");
  });
});

describe("goal routes", () => {
  const GID = "five-year";
  const stored = (kv: MemoryKv, at = T0) => {
    const g = goalService(kv, () => at);
    return g.create({ title: "Plan" }, "operator", GID).then(() => g.revise(GID, { reason: "r", ops: [{ op: "add_node", kind: "thesis", horizon: "short", title: "T", cadence: "daily" }] }, "operator"));
  };
  const regime = (async (_e: unknown, now: number) => ({ at: new Date(now).toISOString(), m: null, error: null })) as never;
  const down = (async () => new Response("down", { status: 503 })) as unknown as typeof fetch;

  test("an empty store lists no goal: none is typed into the code; revise and chat work; chat is 503 without a key", async () => {
    const kv = new MemoryKv();
    const none = createApp({ env: {}, journal: new Journal(kv), readRegimeFn: regime, goals: { now: T0 } });
    expect(((await (await none(new Request("http://x/api/goals"))).json()) as { goals: unknown[] }).goals).toEqual([]);
    await stored(kv);
    const s = stub(toolUse("c1", { reason: "r", ops: [{ op: "update_goal", statement: "New statement" }] }), text("Done."));
    const app = createApp({ env: { ANTHROPIC_API_KEY: "k" }, journal: new Journal(kv), readRegimeFn: regime, research: { messagesStream: s.call }, goals: { now: T0, gate: gate(closed()) } });
    const list = (await (await app(new Request("http://x/api/goals"))).json()) as { goals: { id: string }[]; chat: boolean };
    expect(list.goals.map((g) => g.id)).toEqual([GID]);
    expect(list.chat).toBe(true);
    const post = (p: string, body: unknown) => app(new Request(`http://x${p}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
    const r = await post(`/api/goals/${GID}/revise`, { reason: "page", ops: [{ op: "review", node: "n1" }] });
    expect(r.status).toBe(200);
    expect((await post(`/api/goals/${GID}/revise`, { reason: "bad", ops: [{ op: "nope" }] })).status).toBe(400);
    const c = (await (await post(`/api/goals/${GID}/chat`, { text: "change the statement" })).json()) as { reply: string; goal: GoalDoc };
    expect(c.reply).toBe("Done.");
    expect(c.goal.goal.statement).toBe("New statement");
    expect((await app(new Request("http://x/api/goals/missing"))).status).toBe(404);
    const off = createApp({ env: {}, journal: new Journal(kv), readRegimeFn: regime, goals: { now: T0 } });
    expect((await off(new Request(`http://x/api/goals/${GID}/chat`, { method: "POST", body: JSON.stringify({ text: "x" }) }))).status).toBe(503);
  });

  test("the cron needs CRON_SECRET, records the gate and runs the gate pass with reviews", async () => {
    const kv = new MemoryKv();
    // Written a while ago, so its daily node has come due.
    await stored(kv, T0 - 100 * DAY);
    const app = createApp({ env: { CRON_SECRET: "s" }, journal: new Journal(kv), readRegimeFn: regime, goals: { now: T0, gate: gate(closed()) } });
    expect((await app(new Request("http://x/api/cron/goals"))).status).toBe(401);
    const res = await app(new Request("http://x/api/cron/goals", { headers: { authorization: "Bearer s" } }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { gate: { status: string }; goals: { goals: number; reviews: number } };
    expect(body.gate.status).toBe("recorded");
    expect(body.goals.goals).toBe(1);
    expect(body.goals.reviews).toBe(1);
  });

  test("the agent key lists, reads and revises goals", async () => {
    const kv = new MemoryKv();
    await stored(kv);
    const KEY = "k".repeat(40);
    const app = createApp({ env: { AGENT_KEY: KEY }, journal: new Journal(kv), readRegimeFn: regime, goals: { fetch: down, now: T0 }, agent: { editor: null, fetch: down, now: () => T0 } });
    const auth = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
    const list = (await (await app(new Request("http://x/api/v1/goals", { headers: auth }))).json()) as { goals: { id: string }[] };
    expect(list.goals.map((g) => g.id)).toEqual([GID]);
    expect((await app(new Request(`http://x/api/v1/goals/${GID}`, { headers: auth }))).status).toBe(200);
    const r = await app(new Request(`http://x/api/v1/goals/${GID}/revise`, { method: "POST", headers: auth, body: JSON.stringify({ reason: "radar review", ops: [{ op: "review", node: "n1", note: "nothing new" }] }) }));
    expect(r.status).toBe(200);
    expect((await goalService(kv, () => T0).read(GID)).revisions[0]!.author).toBe("agent");
    expect((await app(new Request("http://x/api/v1/goals/missing", { headers: auth }))).status).toBe(404);
  });
});

describe("macro gate log", () => {
  test("diff: a flip, a crossing and a phase change; n/a is never a flip", () => {
    const a = toLogged(gate(["closed", "closed", "partly", "closed", "closed", "closed", "closed"]), "x");
    const b = toLogged(gate(["open", "open", "open", "closed", "n/a", "closed", "closed"], ["open", "closed"], 2), "y");
    const kinds = diffReads(a, b).map((c) => `${c.kind}:${c.key}:${c.from}>${c.to}`);
    expect(kinds).toEqual(["condition:fed:closed>open", "condition:real:closed>open", "condition:liquidity:partly>open", "confirmation:etf:closed>open", "crossing:ramp_line:0/7>3/7", "phase:phase:1>2"]);
  });

  test("baseline, once a week, and one gate_change on a flip", async () => {
    const kv = new MemoryKv();
    expect((await recordGate({ kv, now: T0, gate: gate(closed()) })).status).toBe("recorded");
    expect((await readQueue(kv)).queue.items).toHaveLength(0);
    expect((await recordGate({ kv, now: T0 + 3 * DAY, gate: gate(closed()) })).status).toBe("skipped");
    const s = closed();
    s[3] = "open";
    const flip = await recordGate({ kv, now: T0 + 7 * DAY, gate: gate(s, undefined, 1, "2026-12-13") });
    expect(flip.status === "recorded" && flip.alerted).toBe(true);
    const item = (await readQueue(kv)).queue.items[0]!;
    expect(item).toMatchObject({ kind: "gate_change", severity: "medium" });
    expect(item.text).toStartWith("Macro gate");
  });

  test("most sources down stores nothing; the log is capped", async () => {
    const kv = new MemoryKv();
    expect((await recordGate({ kv, now: T0, gate: gate(["n/a", "n/a", "n/a", "n/a", "closed", "closed", "closed"]) })).status).toBe("degraded");
    const read = toLogged(gate(closed()), iso(T0));
    await kv.set(GATE_LOG_KEY, { reads: Array(LOG_MAX).fill(read), lastRunAt: null, lastStatus: null });
    await recordGate({ kv, now: T0 + 8 * DAY, gate: gate(closed()) });
    expect((await readGateLog(kv)).reads).toHaveLength(LOG_MAX);
  });
});
