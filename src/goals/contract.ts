// Goals: any big goal as a live tree. A goal splits into nodes on three horizons (long, mid, short); a node is an
// objective, a milestone, a thesis or an action. It holds the aim and the reasoning, never an order or a price level: a
// setup goes to the inbox (src/desk/inbox.ts) with its time and expiry, and a revision that carries one is refused.
// Every node has a review cycle (its cadence) and may carry machine checks and the options still open on it. The tree
// changes only by revisions: a list of ops with a reason and an author (he on the page, Claude in the goal's chat or through the agent API, or the system), appended
// to the goal's log. Check states are written by the rechecks (src/goals/recheck.ts), never by an op.
//
// A goal may be a plan (docs/plans.md): its action nodes then carry a step the desk does by itself, on the paper account.
// Such a step names how its levels are read, never a price.
//
// This file is the contract: types, limits and the hand-written parsers every writer goes through. Bad input is a
// GoalInputError naming the field, which the chat hands back to Claude as a tool error.
import { InputError } from "../core/risk.ts";
import { TIMEFRAMES, type Timeframe } from "../timeframe.ts";
import { isLiveCheck, LIVE_CHECK_KINDS, parseLiveCheck, parseNarrativeSlugs, parseStep, type LiveCheck, type PlanHead, type Step } from "./plan.ts";
import { CMP_OPS, parseCheck, type CmpOp, type ThesisCheck } from "../thesis/contract.ts";

export const GOAL_LIMITS = {
  title: 160,
  statement: 1500,
  body: 2000,
  reason: 600,
  note: 600,
  ops: 40,
  nodes: 200,
  checks: 8,
  options: 6,
  option: 200,
  checkText: 300,
  revisions: 300,
  goals: 50,
} as const;

export const HORIZONS = ["long", "mid", "short"] as const;
export type Horizon = (typeof HORIZONS)[number];
export const NODE_KINDS = ["objective", "milestone", "thesis", "proposal", "action"] as const;
export type NodeKind = (typeof NODE_KINDS)[number];
/** The kinds a revision may write. `proposal` is only on goals from before 27 Dec 2026, retired (src/goals/retire.ts). */
export const WRITE_KINDS = ["objective", "milestone", "thesis", "action"] as const satisfies readonly NodeKind[];
/** How often a node is reviewed. `tick`: its checks follow the watch's tape every few minutes and it is never queued
 * for review. The others queue a review once that long has passed since the last one. */
export const CADENCES = ["tick", "daily", "weekly", "biweekly", "monthly", "quarterly"] as const;
export type Cadence = (typeof CADENCES)[number];
export const CADENCE_DAYS: Record<Exclude<Cadence, "tick">, number> = { daily: 1, weekly: 7, biweekly: 14, monthly: 30, quarterly: 91 };
export const NODE_STATUSES = ["active", "met", "blocked", "dropped"] as const;
export type NodeStatus = (typeof NODE_STATUSES)[number];
export const GOAL_STATUSES = ["active", "met", "dropped"] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];
export { TIMEFRAMES, type Timeframe };
export const SIDES = ["long", "short"] as const;
export type Side = (typeof SIDES)[number];
export type GoalAuthor = "operator" | "agent" | "system";

/** Checks on the macro gate (src/macro.ts), read by the daily goals job. */
export type GateCheck =
  | { kind: "gate_open"; op: CmpOp; count: number }
  | { kind: "gate_condition"; key: string; state: "open" | "closed" }
  | { kind: "gate_phase"; phase: 1 | 2 | 3 | 4 };
export const GATE_CHECK_KINDS = ["gate_open", "gate_condition", "gate_phase"] as const;
/** A node's check: one of the thesis ledger's tape checks (src/thesis/contract.ts) or a gate check. TRUE when the
 * condition the text describes holds. */
export type GoalCheck = ThesisCheck | GateCheck | LiveCheck;
/** Checks that hold a typed price: refused in a goal, retired where an old one has them. */
export const LEVEL_CHECK_KINDS = ["price_vs_level", "price_held"] as const;
export const isLevelCheck = (c: { kind: string }): boolean => (LEVEL_CHECK_KINDS as readonly string[]).includes(c.kind);
export type CheckState = "true" | "false" | "unknown";

export type NodeCheck = {
  id: string;
  text: string;
  check: GoalCheck;
  state: CheckState;
  value: number | string | null;
  source: string | null;
  checkedAt: string | null;
  /** When the state last went between true and false. */
  changedAt: string | null;
};
export type NodeOption = { id: string; text: string; chosen: boolean };
/** A trade proposal as goals held them before 27 Dec 2026. Read only as history, never written. */
export type Proposal = { asset: string; side: Side; timeframe: Timeframe; entry: string; stop: number | null; targets: number[]; size: string; expires: string | null };
/** An order and price checks taken out of use, as they stood: dated history, never a source for a trade. */
export type RetiredOrder = { at: string; status: NodeStatus; proposal: Proposal | null; checks: NodeCheck[] };

export type GoalNode = {
  id: string;
  parent: string | null;
  kind: NodeKind;
  horizon: Horizon;
  title: string;
  body: string;
  cadence: Cadence;
  status: NodeStatus;
  /** A date (YYYY-MM-DD) the node is aimed at, if any. */
  due: string | null;
  checks: NodeCheck[];
  options: NodeOption[];
  /** Always null once the goals pass has run: see `retired`. */
  proposal: Proposal | null;
  retired?: RetiredOrder[];
  /** What the desk does when this node's checks hold (docs/plans.md). Only on a goal with a plan. */
  step?: Step;
  /** A thesis in the ledger this node leans on: "asset:ETH" or "theme:eth-etf-flows". */
  thesisRef: string | null;
  lastReviewedAt: string | null;
  lastReviewNote: string | null;
  createdAt: string;
  updatedAt: string;
};
export type GoalRevision = { rev: number; at: string; author: GoalAuthor; reason: string; changes: string[] };
export type GoalHead = { id: string; title: string; statement: string; status: GoalStatus; createdAt: string; updatedAt: string; headRev: number };
export type GoalDoc = { goal: GoalHead; nodes: GoalNode[]; revisions: GoalRevision[]; plan?: PlanHead };

export type NewCheck = { text: string; check: GoalCheck };
export type GoalOp =
  | { op: "update_goal"; title?: string; statement?: string; status?: GoalStatus }
  | {
      op: "add_node";
      ref: string | null;
      parent: string | null;
      kind: NodeKind;
      horizon: Horizon;
      title: string;
      body: string;
      cadence: Cadence;
      due: string | null;
      thesisRef: string | null;
      checks: NewCheck[];
      options: string[];
      step?: Step;
      /** Put before this step, not last. */
      before?: string;
    }
  | {
      op: "update_node";
      node: string;
      parent?: string | null;
      kind?: NodeKind;
      horizon?: Horizon;
      title?: string;
      body?: string;
      cadence?: Cadence;
      status?: NodeStatus;
      due?: string | null;
      thesisRef?: string | null;
      step?: Step;
    }
  | { op: "update_plan"; until?: string; on_end?: "keep" | "close"; state?: "running" | "paused" | "ended"; narratives?: string[] }
  | { op: "remove_node"; node: string }
  | { op: "add_check"; node: string; text: string; check: GoalCheck }
  | { op: "remove_check"; node: string; check: string }
  | { op: "set_options"; node: string; options: string[] }
  | { op: "choose_option"; node: string; option: string }
  | { op: "review"; node: string; note: string };
export const OP_NAMES = ["update_goal", "add_node", "update_node", "remove_node", "add_check", "remove_check", "set_options", "choose_option", "review", "update_plan"] as const;
export type GoalRevisionInput = { reason: string; ops: GoalOp[] };

export class GoalInputError extends InputError {
  constructor(message: string) {
    super(message);
    this.name = "GoalInputError";
  }
}

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => !!x && typeof x === "object" && !Array.isArray(x);
const fail = (field: string, want: string): never => {
  throw new GoalInputError(`${field}: ${want}`);
};
const at = (field: string, key: string) => (field ? `${field}.${key}` : key);

function strict(x: unknown, field: string, keys: readonly string[]): Obj {
  if (!isObj(x)) return fail(field, "an object");
  for (const k of Object.keys(x)) if (!keys.includes(k)) fail(at(field, k), `unknown field (allowed: ${keys.join(", ")})`);
  return x;
}
function text(o: Obj, field: string, key: string, max: number, opt: { optional?: boolean; empty?: boolean } = {}): string {
  const v = o[key];
  if (v === undefined && opt.optional) return "";
  if (typeof v !== "string") return fail(at(field, key), `text up to ${max} characters`);
  const s = v.trim();
  if (!s && !opt.empty) return fail(at(field, key), "not empty");
  if (s.length > max) return fail(at(field, key), `at most ${max} characters`);
  return s;
}
function oneOf<T extends string>(o: Obj, field: string, key: string, values: readonly T[]): T {
  const v = o[key];
  if (typeof v !== "string" || !values.includes(v as T)) return fail(at(field, key), `one of ${values.join(", ")}`);
  return v as T;
}
function idRef(o: Obj, field: string, key: string): string {
  const v = o[key];
  if (typeof v !== "string" || !/^[A-Za-z0-9_$-]{1,40}$/.test(v)) return fail(at(field, key), "a node id or a ref from this revision");
  return v;
}
function date(o: Obj, field: string, key: string): string | null {
  const v = o[key];
  if (v === null || v === undefined || v === "") return null;
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) return fail(at(field, key), "a date YYYY-MM-DD, or null");
  return v;
}
function thesisRef(o: Obj, field: string, key: string): string | null {
  const v = o[key];
  if (v === null || v === undefined || v === "") return null;
  if (typeof v !== "string" || !/^(asset:[A-Za-z0-9]{1,20}|theme:[a-z0-9-]{1,60})$/.test(v)) return fail(at(field, key), '"asset:<COIN>" or "theme:<slug>", or null');
  return v.startsWith("asset:") ? `asset:${v.slice(6).toUpperCase()}` : v;
}

export function parseGoalCheck(x: unknown, field: string): GoalCheck {
  if (isObj(x) && typeof x.kind === "string" && (GATE_CHECK_KINDS as readonly string[]).includes(x.kind)) {
    if (x.kind === "gate_open") {
      const o = strict(x, field, ["kind", "op", "count"]);
      const n = o.count;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 7) fail(at(field, "count"), "a whole number 0 to 7");
      return { kind: "gate_open", op: oneOf(o, field, "op", CMP_OPS), count: n as number };
    }
    if (x.kind === "gate_condition") {
      const o = strict(x, field, ["kind", "key", "state"]);
      const key = text(o, field, "key", 40);
      return { kind: "gate_condition", key, state: oneOf(o, field, "state", ["open", "closed"] as const) };
    }
    const o = strict(x, field, ["kind", "phase"]);
    if (o.phase !== 1 && o.phase !== 2 && o.phase !== 3 && o.phase !== 4) fail(at(field, "phase"), "1, 2, 3 or 4");
    return { kind: "gate_phase", phase: o.phase as 1 | 2 | 3 | 4 };
  }
  if (isObj(x) && isLevelCheck({ kind: String(x.kind) })) fail(at(field, "kind"), "a goal holds no price levels: put the setup in the inbox (setup_submit), with its expiry");
  if (isObj(x) && isLiveCheck({ kind: String(x.kind) })) return parseLiveCheck(x, field);
  try {
    return parseCheck(x, field);
  } catch (e) {
    if (e instanceof Error) throw new GoalInputError(`${e.message} (or a gate check: ${GATE_CHECK_KINDS.join(", ")}; or a live level: ${LIVE_CHECK_KINDS.join(", ")})`);
    throw e;
  }
}

function parseNewCheck(x: unknown, field: string): NewCheck {
  const o = strict(x, field, ["text", "check"]);
  return { text: text(o, field, "text", GOAL_LIMITS.checkText), check: parseGoalCheck(o.check, at(field, "check")) };
}

function parseOptions(x: unknown, field: string): string[] {
  if (!Array.isArray(x)) return fail(field, `a list of up to ${GOAL_LIMITS.options} options`);
  if (x.length > GOAL_LIMITS.options) fail(field, `at most ${GOAL_LIMITS.options} options`);
  return x.map((v, i) => {
    if (typeof v !== "string" || !v.trim() || v.trim().length > GOAL_LIMITS.option) return fail(`${field}[${i}]`, `text up to ${GOAL_LIMITS.option} characters`);
    return v.trim();
  });
}

const NODE_FIELDS = ["parent", "kind", "horizon", "title", "body", "cadence", "status", "due", "thesis_ref"] as const;
const noOrder = (x: Obj, field: string) => {
  if (x.kind === "proposal" || (x.proposal !== undefined && x.proposal !== null)) fail(field, "a goal holds no orders: put the setup in the inbox (setup_submit), with its expiry");
};

function parseOp(x: unknown, field: string): GoalOp {
  if (!isObj(x)) return fail(field, "an op object");
  noOrder(x, field);
  const op = oneOf(x, field, "op", OP_NAMES);
  switch (op) {
    case "update_goal": {
      const o = strict(x, field, ["op", "title", "statement", "status"]);
      const out: Extract<GoalOp, { op: "update_goal" }> = { op };
      if (o.title !== undefined) out.title = text(o, field, "title", GOAL_LIMITS.title);
      if (o.statement !== undefined) out.statement = text(o, field, "statement", GOAL_LIMITS.statement);
      if (o.status !== undefined) out.status = oneOf(o, field, "status", GOAL_STATUSES);
      if (Object.keys(out).length === 1) fail(field, "change at least one of title, statement, status");
      return out;
    }
    case "add_node": {
      const o = strict(x, field, ["op", "ref", "parent", "kind", "horizon", "title", "body", "cadence", "due", "thesis_ref", "checks", "options", "step", "before"]);
      const kind = oneOf(o, field, "kind", WRITE_KINDS);
      const checks = o.checks === undefined ? [] : o.checks;
      if (!Array.isArray(checks) || checks.length > GOAL_LIMITS.checks) fail(at(field, "checks"), `a list of up to ${GOAL_LIMITS.checks} checks`);
      return {
        op,
        ref: o.ref === undefined ? null : idRef(o, field, "ref"),
        parent: o.parent === undefined || o.parent === null ? null : idRef(o, field, "parent"),
        kind,
        horizon: oneOf(o, field, "horizon", HORIZONS),
        title: text(o, field, "title", GOAL_LIMITS.title),
        body: text(o, field, "body", GOAL_LIMITS.body, { optional: true, empty: true }),
        cadence: o.cadence === undefined ? "weekly" : oneOf(o, field, "cadence", CADENCES),
        due: date(o, field, "due"),
        thesisRef: thesisRef(o, field, "thesis_ref"),
        checks: (checks as unknown[]).map((c, i) => parseNewCheck(c, `${at(field, "checks")}[${i}]`)),
        options: o.options === undefined ? [] : parseOptions(o.options, at(field, "options")),
        ...(o.step === undefined ? {} : { step: kind === "action" ? parseStep(o.step, at(field, "step")) : fail(at(field, "step"), "only on an action") }),
        ...(o.before === undefined ? {} : { before: idRef(o, field, "before") }),
      };
    }
    case "update_node": {
      const o = strict(x, field, ["op", "node", ...NODE_FIELDS, "step"]);
      const out: Extract<GoalOp, { op: "update_node" }> = { op, node: idRef(o, field, "node") };
      if (o.parent !== undefined) out.parent = o.parent === null ? null : idRef(o, field, "parent");
      if (o.kind !== undefined) out.kind = oneOf(o, field, "kind", WRITE_KINDS);
      if (o.horizon !== undefined) out.horizon = oneOf(o, field, "horizon", HORIZONS);
      if (o.title !== undefined) out.title = text(o, field, "title", GOAL_LIMITS.title);
      if (o.body !== undefined) out.body = text(o, field, "body", GOAL_LIMITS.body, { empty: true });
      if (o.cadence !== undefined) out.cadence = oneOf(o, field, "cadence", CADENCES);
      if (o.status !== undefined) out.status = oneOf(o, field, "status", NODE_STATUSES);
      if (o.due !== undefined) out.due = date(o, field, "due");
      if (o.thesis_ref !== undefined) out.thesisRef = thesisRef(o, field, "thesis_ref");
      if (o.step !== undefined) out.step = parseStep(o.step, at(field, "step"));
      if (Object.keys(out).length === 2) fail(field, `change at least one of ${NODE_FIELDS.join(", ")}`);
      return out;
    }
    case "update_plan": {
      const o = strict(x, field, ["op", "until", "on_end", "state", "narratives"]);
      const out: Extract<GoalOp, { op: "update_plan" }> = { op };
      if (o.until !== undefined) out.until = date(o, field, "until") ?? fail(at(field, "until"), "a date YYYY-MM-DD");
      if (o.on_end !== undefined) out.on_end = oneOf(o, field, "on_end", ["keep", "close"] as const);
      if (o.state !== undefined) out.state = oneOf(o, field, "state", ["running", "paused", "ended"] as const);
      if (o.narratives !== undefined) out.narratives = parseNarrativeSlugs(o.narratives);
      if (Object.keys(out).length === 1) fail(field, "change at least one of until, on_end, state, narratives");
      return out;
    }
    case "remove_node": {
      const o = strict(x, field, ["op", "node"]);
      return { op, node: idRef(o, field, "node") };
    }
    case "add_check": {
      const o = strict(x, field, ["op", "node", "text", "check"]);
      return { op, node: idRef(o, field, "node"), text: text(o, field, "text", GOAL_LIMITS.checkText), check: parseGoalCheck(o.check, at(field, "check")) };
    }
    case "remove_check": {
      const o = strict(x, field, ["op", "node", "check"]);
      return { op, node: idRef(o, field, "node"), check: idRef(o, field, "check") };
    }
    case "set_options": {
      const o = strict(x, field, ["op", "node", "options"]);
      return { op, node: idRef(o, field, "node"), options: parseOptions(o.options, at(field, "options")) };
    }
    case "choose_option": {
      const o = strict(x, field, ["op", "node", "option"]);
      return { op, node: idRef(o, field, "node"), option: idRef(o, field, "option") };
    }
    case "review": {
      const o = strict(x, field, ["op", "node", "note"]);
      return { op, node: idRef(o, field, "node"), note: text(o, field, "note", GOAL_LIMITS.note, { optional: true, empty: true }) };
    }
  }
}

/** A revision as sent: {reason, ops}. */
export function parseRevision(raw: unknown): GoalRevisionInput {
  const o = strict(raw, "", ["reason", "ops"]);
  const reason = text(o, "", "reason", GOAL_LIMITS.reason);
  if (!Array.isArray(o.ops) || o.ops.length === 0 || o.ops.length > GOAL_LIMITS.ops) return fail("ops", `a list of 1 to ${GOAL_LIMITS.ops} ops`);
  return { reason, ops: o.ops.map((x, i) => parseOp(x, `ops[${i}]`)) };
}

export function parseNewGoal(raw: unknown): { title: string; statement: string } {
  const o = strict(raw, "", ["title", "statement", "decompose"]);
  return { title: text(o, "", "title", GOAL_LIMITS.title), statement: text(o, "", "statement", GOAL_LIMITS.statement, { optional: true, empty: true }) };
}

export const isGoalId = (s: string) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(s);
