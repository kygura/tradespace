// Talking to a goal. He writes; Claude reads the goal's tree, its live check states, the macro gate and the
// conversation so far, answers, and changes the tree with the revise_goal tool, as many rounds as it needs (at most
// MAX_TOOL_ROUNDS). Each tool call goes through the same parser and compare-and-set as every other writer
// (src/goals/service.ts) and lands as a logged revision by "agent"; a bad op goes back to Claude as a tool error, so
// it can fix it. The conversation is kept with the goal (goal:chat:<id>), so the back-and-forth carries on across
// visits, and Claude in Duet reads it through the agent API (goal_read).
import type { BetaContentBlock, BetaMessageParam, BetaToolResultBlockParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { cachedSystem, runToEnd, type MessagesStream } from "../research/claude.ts";
import { gateLines, type MacroGate } from "../macro.ts";
import { CADENCES, GATE_CHECK_KINDS, GOAL_LIMITS, HORIZONS, isLevelCheck, NODE_STATUSES, OP_NAMES, WRITE_KINDS, type GoalDoc } from "./contract.ts";
import { CHECK_KINDS, CMP_OPS, METRICS } from "../thesis/contract.ts";
import { PLAN_SHAPE } from "./plan.ts";
import { viewOf, type GoalService } from "./service.ts";
import { thesisCheckText } from "./text.ts";
import type { ChatTurn } from "./store.ts";

export const REVISE_TOOL_NAME = "revise_goal";
export const MAX_TOOL_ROUNDS = 4;
export const CHAT_MAX_TOKENS = 16_000;
export const CHAT_CONTEXT_TURNS = 24;
export const MAX_TEXT = 4000;

export const GOAL_SYSTEM = `You work on one of his goals in Tradespace, his trading desk. He is a discretionary crypto trader on prop-firm accounts (Propr, Breakout/Kraken Prop). A goal is a live tree: nodes on three horizons (long, mid, short), each an objective, a milestone, a thesis or an action. It holds the aim and the reasoning in words, never an order or a price level. Every node has a review cycle (cadence) and may carry machine checks (what code verifies, tape or macro gate), the options still open on it, and a due date.

How you work:
- Answer what he asked, plainly and briefly. Then change the tree with ${REVISE_TOOL_NAME} when what he said changes it: a new or revised thesis, a decision he made, a step done, a node to drop. Whatever you two settle goes into the tree in the same turn; say in one line what you changed.
- When he states a goal or asks you to break one down: decompose it top to bottom. Long horizon: the end state and the phases that decide timing. Mid: milestones with dates. Short: the theses behind the next weeks. Actions for steps that are his to do. Give each node the cadence its horizon needs: short theses daily, milestones weekly or monthly, long objectives quarterly.
- No orders and no price levels in the tree, in a node, a check, a title or a body: positions are dynamic, and levels are worked out from the market when a trade is made. When he wants a trade or gives a level, say it belongs in the setups inbox, where it gets its time, timeframe and expiry; put only the reasoning here.
- Checks must be things code can verify. Tape kinds (${CHECK_KINDS.filter((k) => k !== "unknown" && !isLevelCheck({ kind: k })).join(", ")}) read the watch's Hyperliquid tape; gate kinds (${GATE_CHECK_KINDS.join(", ")}) read the macro gate. A check is TRUE when the condition in its text holds. Something code cannot verify goes in the body, not a check.
- He decides. Put open choices on a node as options; choose one only when he has chosen it. Weigh longs and shorts the same: where a thesis has a short side, say it too. No hard-coded risk rules or position sizes he did not give.
- You never place orders. Never invent facts, prices or dates: use the live check values and the gate below, what he says, and what is in the tree. When you need a number you do not have, say so.
- Keep node titles short and concrete. Bodies carry the reasoning in a few sentences. Do not restate the whole tree back to him.

A goal with \`plan\` is one the desk carries out by itself, on the paper account (docs/plans.md). Its steps are action nodes with \`step\`. Change them with add_node {kind: "action", ..., step: {do, wait_days?}, checks: what it waits for, before?: step id}, update_node {node, step}, update_node {node, status: "dropped"}, and update_plan {until?, on_end?, state?: running|paused|ended, narratives?: [slug]}. A step that has run stays as it was. ${PLAN_SHAPE}
Only a goal with \`plan\` takes steps. A new plan is written in "Ask the desk".

${REVISE_TOOL_NAME} takes {reason, ops}. Ops, applied in order, all or none:
- update_goal {title?, statement?, status?: active|met|dropped}
- add_node {ref?, parent?: node id or ref, kind: ${WRITE_KINDS.join("|")}, horizon: ${HORIZONS.join("|")}, title, body?, cadence?: ${CADENCES.join("|")}, due?: YYYY-MM-DD, thesis_ref?: "asset:BTC" | "theme:<slug>", checks?: [{text, check}], options?: [text]}. A ref names the new node for later ops in the same call.
- update_node {node, and any of parent, kind, horizon, title, body, cadence, status: ${NODE_STATUSES.join("|")}, due, thesis_ref}
- remove_node {node} (removes what is under it too)
- add_check {node, text, check}; remove_check {node, check: check id}
- set_options {node, options: [text]}; choose_option {node, option: option id} (only on his word)
- review {node, note?}: marks a node reviewed now
Check shapes: funding_sign {kind, asset, sign: positive|negative}; funding_z {kind, asset, lookback_h, op, z}; oi_change {kind, asset, window_h, op, pct, price_dir?}; vs_btc {kind, asset, window_h, op, pct}; liquidations {kind, asset, side, window_h, op, usd}; metric_threshold {kind, series: "<metric>:<COIN>", op, value} with metric one of ${METRICS.join(", ")}; gate_open {kind, op, count 0-7}; gate_condition {kind, key, state: open|closed} (keys as in the gate lines); gate_phase {kind, phase 1-4}. op is one of ${CMP_OPS.join(" ")}.
Limits: ${GOAL_LIMITS.nodes} nodes a goal, ${GOAL_LIMITS.checks} checks and ${GOAL_LIMITS.options} options a node, ${GOAL_LIMITS.ops} ops a call.`;

export const REVISE_TOOL = {
  name: REVISE_TOOL_NAME,
  description: "Change the goal's tree: a list of ops applied in order, all or none, logged as one revision with your reason. Returns the changes made, or the error to fix.",
  input_schema: {
    type: "object" as const,
    required: ["reason", "ops"],
    properties: {
      reason: { type: "string", maxLength: GOAL_LIMITS.reason, description: "Why, in one line, in terms of what he said or what the tape shows." },
      ops: {
        type: "array",
        minItems: 1,
        maxItems: GOAL_LIMITS.ops,
        items: { type: "object", required: ["op"], properties: { op: { type: "string", enum: [...OP_NAMES] } } },
        description: "The ops, shaped as the system prompt says.",
      },
    },
  },
};

/** The tree as Claude reads it: compact, ids first, live check values with their time. */
export function treeText(doc: GoalDoc, now: number): string {
  const v = viewOf(doc, now);
  const nodes = doc.nodes.map((n) => ({
    id: n.id,
    parent: n.parent,
    kind: n.kind,
    horizon: n.horizon,
    title: n.title,
    ...(n.body && { body: n.body }),
    ...(n.step && { step: n.step }),
    cadence: n.cadence,
    status: n.status,
    ...(n.due && { due: n.due }),
    ...(n.thesisRef && { thesis_ref: n.thesisRef }),
    ...(n.checks.some((c) => !isLevelCheck(c.check)) && { checks: n.checks.filter((c) => !isLevelCheck(c.check)).map((c) => ({ id: c.id, text: c.text, check: c.check, reads: thesisCheckText(c.check), state: c.state, value: c.value, checkedAt: c.checkedAt })) }),
    ...(n.options.length && { options: n.options }),
    ...(n.lastReviewedAt && { lastReviewedAt: n.lastReviewedAt, lastReviewNote: n.lastReviewNote }),
    ...(v.due.includes(n.id) && { reviewDue: true }),
  }));
  const goal = { id: doc.goal.id, title: doc.goal.title, statement: doc.goal.statement, status: doc.goal.status };
  const revs = doc.revisions.slice(0, 8).map((r) => ({ rev: r.rev, at: r.at, author: r.author, reason: r.reason, changes: r.changes.slice(0, 12) }));
  return JSON.stringify({ goal, ...(doc.plan && { plan: doc.plan }), nodes, recentRevisions: revs });
}

export function toMessages(history: ChatTurn[], text: string, context: string): BetaMessageParam[] {
  const out: BetaMessageParam[] = [];
  for (const t of history.slice(-CHAT_CONTEXT_TURNS)) {
    const body = t.role === "assistant" && t.changes?.length ? `${t.text || "(no reply)"}\n\n[changed] ${t.changes.join("; ")}` : t.text || "(empty)";
    if (out.length && out.at(-1)!.role === t.role) out.at(-1)!.content = `${out.at(-1)!.content as string}\n\n${body}`;
    else out.push({ role: t.role, content: body });
  }
  if (out[0]?.role === "assistant") out.shift();
  const msg = `${context}\n\n${text}`;
  if (out.at(-1)?.role === "user") out.at(-1)!.content = `${out.at(-1)!.content as string}\n\n${msg}`;
  else out.push({ role: "user", content: msg });
  return out;
}

export type GoalChatDeps = { goals: GoalService; call: MessagesStream; model: string; now: () => number; gate?: () => Promise<MacroGate | null> };
export type GoalChatResult = { reply: string; changes: string[]; goal: GoalDoc };

/** His message with what Claude reads beside it: the talk so far, the tree and the live gate. */
export async function goalAsk(id: string, text: string, deps: Pick<GoalChatDeps, "goals" | "now" | "gate">): Promise<{ msg: string; doc: GoalDoc; messages: BetaMessageParam[] }> {
  const msg = text.trim();
  if (!msg) throw new RangeError("Type a message");
  if (msg.length > MAX_TEXT) throw new RangeError(`At most ${MAX_TEXT} characters`);
  const doc = await deps.goals.read(id);
  const history = await deps.goals.chat(id);
  const gate = deps.gate ? await deps.gate().catch(() => null) : null;
  const now = deps.now();
  const context = [
    `[current time ${new Date(now).toISOString()}]`,
    `[the goal now] ${treeText(doc, now)}`,
    gate ? `[macro gate, live] ${gateLines(gate).join(" | ")}` : "[macro gate unavailable]",
  ].join("\n");
  return { msg, doc, messages: toMessages(history, msg, context) };
}

/** One message from him: Claude's answer, the tree changes it made, and the goal as it now stands. */
export async function goalChat(id: string, text: string, deps: GoalChatDeps): Promise<GoalChatResult> {
  const asked = await goalAsk(id, text, deps);
  const { msg, messages } = asked;
  let doc = asked.doc;
  const changes: string[] = [];
  let reply = "";
  for (let round = 0; ; round++) {
    const { final } = await runToEnd(deps.call, { model: deps.model, max_tokens: CHAT_MAX_TOKENS, system: cachedSystem(GOAL_SYSTEM), tools: [REVISE_TOOL], messages });
    const uses = final.content.filter((b): b is Extract<BetaContentBlock, { type: "tool_use" }> => b.type === "tool_use");
    reply = final.content.map((b) => (b.type === "text" ? b.text : "")).join("").trim();
    if (final.stop_reason !== "tool_use" || uses.length === 0) break;
    if (round >= MAX_TOOL_ROUNDS) {
      reply ||= "Stopped after several revision rounds without a final answer.";
      break;
    }
    messages.push({ role: "assistant", content: final.content });
    const results: BetaToolResultBlockParam[] = [];
    for (const u of uses) {
      if (u.name !== REVISE_TOOL_NAME) {
        results.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify({ error: `unknown tool ${u.name}` }), is_error: true });
        continue;
      }
      try {
        const r = await deps.goals.revise(id, u.input, "agent");
        doc = r.goal;
        changes.push(...r.changes);
        results.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify({ changes: r.changes, rev: r.goal.goal.headRev }) });
      } catch (e) {
        results.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify({ error: e instanceof Error ? e.message : String(e) }), is_error: true });
      }
    }
    messages.push({ role: "user", content: results });
  }
  const at = new Date(deps.now()).toISOString();
  await deps.goals.store.appendChat(id, [
    { role: "user", text: msg, at },
    { role: "assistant", text: reply, at, ...(changes.length && { changes }) },
  ]);
  return { reply, changes, goal: doc };
}

export const DECOMPOSE_PROMPT =
  "Break this goal down: the long-horizon end state and what decides its timing, mid-horizon milestones with dates, and the short-horizon theses for the coming weeks, with checks code can verify and options where the choice is mine. Ask me what you need where the goal leaves it open.";
