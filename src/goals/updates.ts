// Plan updates: revisions to the five-year goal that he approved in the chat, shipped with the code and applied once to
// the stored goal (the goal lives in the store, so a change to the seed never reaches it). Each update finds its nodes
// by the titles the seed gave them; a node he renamed or removed is left alone. Applied on the goals list read and by
// the daily goals job, right after the seed; a key per update keeps it to once, and a failed apply frees the key.
//
// CLOSED on 27 Dec 2026: no new entry here. A goal change is a dated revision through the goals API
// (POST /api/v1/goals/:id/revise, or the goal's chat). These three stay because a fresh store still needs them after the seed.
import type { Kv } from "../journal/store.ts";
import type { GoalNode } from "./contract.ts";
import { FIVE_YEAR_ID } from "./seed.ts";
import { goalService, type GoalView } from "./service.ts";

const TEN_YEARS_MS = 10 * 365 * 86_400_000;
export const UPDATE_KEY = (id: string) => `goal:update:${id}`;

type Revision = { reason: string; ops: Record<string, unknown>[] };
export type PlanUpdate = { id: string; goal: string; build: (g: GoalView) => Revision | null };

const byTitle = (g: GoalView, start: string): GoalNode | undefined => g.nodes.find((n) => n.title.startsWith(start));
const price = (op: string, level: number) => ({ kind: "price_vs_level", asset: "BTC", op, level });
const dropChecks = (n: GoalNode, texts: string[]) => n.checks.filter((c) => texts.some((t) => c.text.startsWith(t))).map((c) => ({ op: "remove_check", node: n.id, check: c.id }));

/** Dec 6 2026: BTC wicked to 40.8K on Dec 5. His yes: the deep scenario first, the long ladder re-cut under the new
 * floor, a branch for the 150K top breaking. */
export function wick40kRevision(g: GoalView): Revision | null {
  const bottom = byTitle(g, "BTC bottom by end Q1 2027");
  if (!bottom) return null;
  const ladder = byTitle(g, "BTC long ladder at the realized price");
  const highShort = byTitle(g, "BTC short from the 61.7-66K rally zone");
  const timing = byTitle(g, "When the next bull run starts");
  const end = g.nodes.find((n) => n.kind === "objective" && n.horizon === "long" && n.parent === null);
  const note = "Dec 5 wick to 40.8K";
  const ops: Record<string, unknown>[] = [];

  ops.push(
    {
      op: "update_node",
      node: bottom.id,
      title: "BTC bottom: the 40.8K wick is the low, or one more leg into 30-40K",
      body:
        "The Dec 5 wick to 40.8K put BTC in the deep band the plan weighted at 20% on Dec 1 (37-45K). The 54-68K band and the 48-53K realized-price leg both failed as floors; about 46.6K on Dec 6. Deep scenario first. " +
        "C1. 40.8K is the low (40%): a base between 40.8K and 48K, then a reclaim of 48-53K. That reads as dislocation, and 150K is about 3.7x from the low. " +
        "C2. One more leg into 30-40K (40%), your dislocation range: 150K is 5x from 30K. " +
        "Break (20%): the 150K top stops holding (the break thesis). " +
        "Weights are mine; set yours. The failed floors are now resistance: 48-53K is the first bear-rally short zone, and 54K is where the deep read is wrong.",
    },
    ...dropChecks(bottom, ["BTC under 54K", "BTC over 66K", "BTC under 45K"]),
    { op: "add_check", node: bottom.id, text: "BTC under 40.8K (a new low: C2 in play)", check: price("<", 40800) },
    { op: "add_check", node: bottom.id, text: "BTC over 53K (48-53K reclaimed: the dislocation read)", check: price(">", 53000) },
    { op: "add_check", node: bottom.id, text: "BTC under 30K (under the 30-40K range: the break in play)", check: price("<", 30000) },
    { op: "set_options", node: bottom.id, options: ["Weights 40 / 40 / 20", "More on C2 (one more leg into 30-40K)", "More on the break"] },
    { op: "review", node: bottom.id, note },
  );

  if (ladder) {
    ops.push(
      {
        op: "update_node",
        node: ladder.id,
        title: "BTC long ladder under the new floor",
        body:
          "Re-cut Dec 6. The old ladder (53.3 / 51.3 / 48.0K, stop 44.6K) was run through on Dec 5. New rungs: a retest of the 40.8K low, the middle of the 30-40K range, its bottom. " +
          "Under 29K is the break branch, not a deeper rung. Targets: back to 48K, then 53K, the old realized-price band.",
        proposal: { asset: "BTC", side: "long", timeframe: "1d", entry: "ladder 41,000 / 35,000 / 30,500", stop: 29000, targets: [48000, 53000], size: "" },
      },
      ...dropChecks(ladder, ["BTC at the top rung", "BTC at the stop"]),
      { op: "add_check", node: ladder.id, text: "BTC at the first rung (41K or under)", check: price("<=", 41000) },
      { op: "add_check", node: ladder.id, text: "BTC at the stop (29K or under)", check: price("<=", 29000) },
      { op: "set_options", node: ladder.id, options: ["Keep 41 / 35 / 30.5K, stop 29K", "Only the 41K and 35K rungs"] },
      { op: "review", node: ladder.id, note },
    );
  }

  ops.push({
    op: "add_node",
    parent: bottom.id,
    kind: "proposal",
    horizon: "short",
    title: "BTC short into the old 48-53K band",
    body: "The floors that failed are the first resistance. While the deep read holds, rallies into 48-53K are shorts; a move over 54K turns the read and takes the setup off.",
    proposal: { asset: "BTC", side: "short", timeframe: "4h", entry: "48,000-53,000 on a rally", stop: 54100, targets: [41000], size: "" },
    checks: [
      { text: "BTC in the zone (48K or over)", check: price(">=", 48000) },
      { text: "BTC over 54K: the setup is off", check: price(">", 54000) },
    ],
  });

  if (highShort) {
    ops.push(
      {
        op: "update_node",
        node: highShort.id,
        body: "Parked after the Dec 5 wick: BTC is about 15K under the zone. Stays the bear-rally short if price gets back to 61.7-66K with no daily close over 66K. The planned short of Nov 25: 62,800, stop 63,550, target 60,550.",
      },
      { op: "review", node: highShort.id, note },
    );
  }

  if (end) {
    ops.push({
      op: "add_node",
      parent: end.id,
      kind: "thesis",
      horizon: "long",
      title: "Break: the 150K top stops holding",
      body:
        "Your read (Dec 6): at a 30-40K dislocation, either the next bull pays bigger multiples than planned or the market breaks and the paradigm changes. With 60K as the bottom, 150K was 2-3x; from 40.8K it is about 3.7x, from 30K 5x. " +
        "My test for the break: the low goes under 30K, or BTC cannot get back over 53K before the season starts. Then 150K stops being the top to plan for, and the dry powder and sizing need a new one.",
      cadence: "weekly",
      checks: [
        { text: "BTC under 30K (the break in play)", check: price("<", 30000) },
        { text: "BTC over 53K (the dislocation read holds)", check: price(">", 53000) },
      ],
      options: ["Keep 150K as the top", "Plan on a lower top", "Plan on a higher multiple from the lower floor"],
    });
  }

  const old = "and the 54-68K band holds";
  if (timing && timing.body.includes(old)) {
    ops.push(
      { op: "update_node", node: timing.id, body: timing.body.replace(old, "and the 40.8K low holds (the 54-68K band this assumed broke on Dec 5)") },
      { op: "review", node: timing.id, note },
    );
  }

  return {
    reason: "BTC wicked to 40.8K on Dec 5: deep scenario first, the long ladder re-cut under the new floor, a branch for the 150K top breaking (his yes, Dec 6)",
    ops,
  };
}

/** Dec 21 2026: the Breakout 10K and 25K evaluations are breached and the Propr 25K Turbo was never bought; the one live
 * account is the Propr 10K Pro evaluation (his words). The 25K comes back when he buys it. */
export function accounts1221Revision(g: GoalView): Revision | null {
  const pass25 = byTitle(g, "Pass Propr 25K Turbo");
  const fund = byTitle(g, "$300K funded by end Q1 2027");
  const old = "Pass Propr 25K Turbo (running). ";
  const ops: Record<string, unknown>[] = [];
  if (pass25) ops.push({ op: "remove_node", node: pass25.id });
  if (fund && fund.body.includes(old)) {
    ops.push(
      { op: "update_node", node: fund.id, body: fund.body.replace(old, "Pass the Propr 10K Pro evaluation (the one live account; the Breakout 10K and 25K are breached). ") },
      { op: "review", node: fund.id, note: "Dec 21: Breakout 10K and 25K breached; no Propr 25K bought" },
    );
  }
  if (!ops.length) return null;
  return { reason: "Accounts on Dec 21: Breakout 10K and 25K breached, the Propr 25K Turbo never bought (dropped until it is); the Propr 10K Pro evaluation is the live account", ops };
}

/** The milestone names no account: which ones are live comes from the desk's list, not from a sentence that goes stale. */
export function liveAccountsRevision(g: GoalView): Revision | null {
  const fund = byTitle(g, "$300K funded by end Q1 2027");
  const old = "Pass the Propr 10K Pro evaluation (the one live account; the Breakout 10K and 25K are breached). ";
  if (!fund?.body.includes(old)) return null;
  return {
    reason: "The funding milestone no longer names accounts: the desk's account list says which are live",
    ops: [{ op: "update_node", node: fund.id, body: fund.body.replace(old, "Pass the live Propr evaluation (the desk's account list says which). ") }],
  };
}

export const PLAN_UPDATES: PlanUpdate[] = [
  { id: "2026-12-06-wick-40k", goal: FIVE_YEAR_ID, build: wick40kRevision },
  { id: "2026-12-21-accounts", goal: FIVE_YEAR_ID, build: accounts1221Revision },
  { id: "2026-12-21-live-accounts", goal: FIVE_YEAR_ID, build: liveAccountsRevision },
];

/** Applies the plan updates not yet applied. Returns the ids it applied. */
export async function applyPlanUpdates(kv: Kv, now: () => number = Date.now, updates: PlanUpdate[] = PLAN_UPDATES): Promise<string[]> {
  const goals = goalService(kv, now);
  const done: string[] = [];
  for (const u of updates) {
    if ((await kv.get(UPDATE_KEY(u.id))) != null) continue;
    if ((await goals.store.read(u.goal)) === null) continue;
    if (!(await kv.setNx(UPDATE_KEY(u.id), new Date(now()).toISOString(), TEN_YEARS_MS))) continue;
    try {
      const rev = u.build(await goals.view(u.goal));
      if (!rev) {
        await kv.del(UPDATE_KEY(u.id));
        continue;
      }
      await goals.revise(u.goal, rev, "agent");
      done.push(u.id);
    } catch (e) {
      await kv.del(UPDATE_KEY(u.id));
      console.warn(`goal update ${u.id}: ${e instanceof Error ? e.message : e}`);
    }
  }
  return done;
}
