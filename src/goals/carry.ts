// The order loop's part of a plan (docs/plans.md): does the step the watch marked, on the paper account, and closes the books
// on a plan that is over. Levels, size and price are read now, through the same code as an order in words. Each step is
// claimed before anything is sent, so it is never done twice.
import { Refused, proprPositions, type TradeCtx } from "../core/propr.ts";
import { InputError } from "../core/risk.ts";
import { scrub } from "../exec/propr.ts";
import { plainReasons } from "../engine/words.ts";
import { PAPER_ID } from "../paper/kv.ts";
import { runPlan } from "../say/index.ts";
import type { Action, Side } from "../say/intent.ts";
import { price, resolve, type Position } from "../say/resolve.ts";
import type { GoalDoc } from "./contract.ts";
import { nextStep, ownerExits, stepWords, stopSpec, type PlanHead, type StepDo } from "./plan.ts";
import { logged, planEvent } from "./steps.ts";
import { GoalStore, NO_CHANGE } from "./store.ts";

/** One marked longer ago than this goes back to waiting: its conditions are looked at again. */
const LATE_MS = 15 * 60_000;
/** One that was being done when the server stopped is never tried again by itself. */
const CUT_OFF_MS = 2 * 60_000;
const LEFT = "The trade stays open, with its stop.";

function actionOf(s: StepDo, p: PlanHead): Action {
  const on = { coin: p.coin, side: p.side };
  switch (s.act) {
    case "open": return { do: "enter", ...on, how: { work: "market" }, risk: { pct: s.risk_pct }, stop: stopSpec(s.stop, p.timeframe), timeframe: p.timeframe, ...(ownerExits(p.timeframe) ? { exit: "owner" as const } : { reach: { r: s.target_r! } }) };
    case "stop": return { do: "exits", ...on, stop: stopSpec(s.stop, p.timeframe) };
    case "trail": return { do: "trail", ...on, percent: s.percent };
    case "reduce": return { do: "close", ...on, how: { work: "market" }, percent: s.percent };
    case "close": return { do: "close", ...on, how: { work: "market" }, percent: 100 };
  }
}
const held = async (c: TradeCtx, coin: string, side: Side): Promise<Position | null> =>
  (((await proprPositions(c, PAPER_ID)) as { positions?: Position[] }).positions ?? []).find((p) => p.symbol === coin && p.side === side) ?? null;
const words = (e: unknown) => scrub(e instanceof Error ? e.message : String(e));

const didWords = (s: StepDo, stop: number): string =>
  s.act === "stop" ? `Moved the stop to ${price(stop)}` : s.act === "trail" ? `The stop now trails ${s.percent}% behind the best price` : s.act === "reduce" ? `Closed ${s.percent}% of the trade` : "Closed the trade";

type Did = { words: string; note: string };
/** Sends one step. Throws `Later` when nothing was sent and it can simply be tried again. */
class Later extends Error {}
async function send(c: TradeCtx, d: GoalDoc, s: StepDo, reason: string): Promise<Did> {
  const p = d.plan!;
  let r: Awaited<ReturnType<typeof resolve>>;
  try {
    r = await resolve(c, actionOf(s, p), { account: PAPER_ID, text: reason, extra: { reason } });
  } catch (e) {
    throw e instanceof Refused || e instanceof InputError ? e : new Later(words(e));
  }
  if (!r.ok) throw new Refused(r.problem);
  const { plan } = r;
  if (s.act === "stop" && plan.position?.stop != null) {
    const to = Number(plan.args.stop);
    if (p.side === "long" ? to <= plan.position.stop : to >= plan.position.stop) return { words: `The stop stayed at ${price(plan.position.stop)}`, note: `The step's own came to ${price(to)}, which is no tighter.` };
  }
  const out = (await runPlan(c, plan, false)) as { status?: string; reasons?: string[]; accounts?: Array<{ decision?: { qty?: number; riskUsd?: number } }> };
  if (out.status === "refused" || out.status === "failed" || out.status === "error") throw new Refused(plainReasons(out.reasons ?? []).join(" ") || "The checks refused it.");
  const got = s.act === "open" ? out.accounts?.[0]?.decision : null;
  return { words: s.act === "open" && !got?.qty ? plan.words : got?.qty ? `${p.side === "long" ? "Bought" : "Sold"} ${got.qty} ${p.coin}, stop ${price(Number(plan.args.stop))}${got.riskUsd ? `, $${got.riskUsd.toFixed(2)} at risk` : ""}` : didWords(s, Number(plan.args.stop)), note: plan.notes.join(" ") };
}

/** What the checks would say to the plan's first opening step at the market now, so that a stop no account takes is known
 * when the plan is written and not weeks later. Sends nothing. */
export async function tryNow(c: TradeCtx, d: GoalDoc): Promise<string | null> {
  const n = nextStep(d);
  if (!c.paper || n?.step.do.act !== "open") return null;
  try {
    const r = await resolve(c, actionOf(n.step.do, d.plan!), { account: PAPER_ID, text: n.title, extra: { reason: n.title } });
    if (!r.ok) return `"${n.title}" would be refused now: ${r.problem}`;
    const out = (await runPlan(c, r.plan, true)) as { status?: string; reasons?: string[]; accounts?: Array<{ decision?: { accepted?: boolean; reasons?: string[] } }> };
    const one = out.accounts?.[0]?.decision;
    const why = one?.accepted === false ? (one.reasons ?? []) : out.status === "refused" ? (out.reasons ?? []) : [];
    return why.length ? `"${n.title}" would be refused now, and the plan would pause: ${plainReasons(why).join(" ")}` : `"${n.title}" would go through now, with its stop at ${r.plan.args.stop}.`;
  } catch (e) {
    return `"${n.title}" could not be tried against the market now: ${words(e)}`;
  }
}

export async function carryOutPlans(kv: TradeCtx["kv"], c: TradeCtx): Promise<void> {
  if (!c.paper) throw new Error("not the paper account: nothing sent");
  const store = new GoalStore(kv);
  const now = (c.now ?? Date.now)();
  const at = new Date(now).toISOString();

  /** Changes the plan if it still is as it was read, and tells the reviews. */
  async function settle(id: string, fn: (d: GoalDoc) => { text: string; severity?: "low" | "medium" } | null): Promise<void> {
    let said: ReturnType<typeof fn> = null;
    const d = await store.mutate(id, (x) => (x?.plan && (said = fn(x)) ? { doc: x, value: x } : NO_CHANGE));
    if (d !== NO_CHANGE && said) await planEvent(kv, d, at, (said as { text: string }).text, (said as { severity?: "low" | "medium" }).severity);
  }
  const over = (d: GoalDoc, why: string) => {
    Object.assign(d.plan!, { state: "ended", endedAt: at, why });
    for (const n of d.nodes) if (n.step && !n.step.ran) n.status = "dropped";
    const thesis = d.nodes.find((n) => n.id === d.plan!.thesisNode);
    if (thesis) thesis.status = "met";
    d.goal.status = "met";
    logged(d, at, `Plan over. ${why}`);
    return { text: `over. ${why}`, severity: "medium" as const };
  };
  const stopFor = (d: GoalDoc, nodeId: string, why: string) => {
    d.nodes.find((n) => n.id === nodeId)!.status = "blocked";
    Object.assign(d.plan!, { state: "paused", pausedBy: "desk", why });
    logged(d, at, `Paused: ${why}`);
    return { text: `paused. ${why}`, severity: "medium" as const };
  };

  async function one(id: string): Promise<void> {
    const d = await store.read(id);
    const p = d?.plan;
    if (!d || !p || p.state === "ended") return;
    if (p.account !== PAPER_ID) throw new Error("a plan runs on the paper account only");

    if (p.state === "ending") {
      const pos = p.positionId ? await held(c, p.coin, p.side) : null;
      const open = pos?.position_id === p.positionId ? pos : null;
      let tail = open ? LEFT : "";
      if (open && p.on_end === "close") {
        try {
          await send(c, d, { act: "close" }, `Plan "${d.goal.title}" is over`);
          tail = "The trade was closed, as you asked for.";
        } catch (e) {
          if (e instanceof Later) return;
          tail = `The trade could not be closed: ${words(e)} It is still open.`;
        }
      }
      return settle(id, (x) => (x.plan!.state === "ending" ? over(x, `${x.plan!.why ?? ""} ${tail}`.trim()) : null));
    }

    const n = nextStep(d);
    if (n?.step.actingAt && !n.step.ran && n.status === "active") {
      if (now - Date.parse(n.step.actingAt) > CUT_OFF_MS) await settle(id, (x) => stopFor(x, n.id, `the server stopped while "${n.title}" was being done. Look at the paper account: it may or may not have gone through.`));
      return;
    }
    // The trade is gone and the plan didn't close it: its stop, its trail or the owner did.
    if (p.positionId) {
      const pos = await held(c, p.coin, p.side);
      if (pos?.position_id !== p.positionId) return settle(id, (x) => (x.plan!.positionId === p.positionId && x.plan!.state !== "ended" && !nextStep(x)?.step.actingAt ? over(x, "The trade was closed: by its stop, its trail or by hand.") : null));
    }
    if (p.state !== "running") return;
    if (!n) return p.positionId ? undefined : settle(id, (x) => (nextStep(x) || x.plan!.positionId ? null : over(x, "Every step is done and nothing is open.")));
    if (!n.step.metAt) return;
    if (now - Date.parse(n.step.metAt) > LATE_MS) {
      await store.mutate(id, (x) => {
        const s = x?.nodes.find((y) => y.id === n.id)?.step;
        if (!s?.metAt || s.actingAt) return NO_CHANGE;
        delete s.metAt;
        return { doc: x!, value: true };
      });
      return;
    }
    // Claimed on the step exactly as it was read: a change to it meanwhile wins.
    const mine = await store.mutate(id, (x) => {
      const y = x ? nextStep(x) : undefined;
      if (x?.plan?.state !== "running" || y?.id !== n.id || !y.step.metAt || y.step.actingAt || JSON.stringify(y.step.do) !== JSON.stringify(n.step.do)) return NO_CHANGE;
      y.step.actingAt = at;
      return { doc: x, value: true };
    });
    if (mine === NO_CHANGE) return;
    const s = n.step.do;
    let did: Did;
    try {
      if (s.act !== "open" && !p.positionId) throw new Refused(`no ${p.coin} ${p.side} of this plan is open.`);
      if (s.act === "open" && !p.positionId && (await held(c, p.coin, p.side))) throw new Refused(`a ${p.coin} ${p.side} that isn't this plan's is already open here.`);
      did = await send(c, d, s, `Plan "${d.goal.title}": ${n.title}`);
    } catch (e) {
      if (e instanceof Later) {
        await store.mutate(id, (x) => {
          const y = x?.nodes.find((y) => y.id === n.id)?.step;
          if (!y) return NO_CHANGE;
          delete y.metAt;
          delete y.actingAt;
          return { doc: x!, value: true };
        });
        throw e;
      }
      return settle(id, (x) => stopFor(x, n.id, `"${n.title}" was refused: ${words(e)}`));
    }
    const pos = s.act === "close" ? null : await held(c, p.coin, p.side).catch(() => undefined);
    await settle(id, (x) => {
      const y = x.nodes.find((y) => y.id === n.id)!;
      y.status = "met";
      y.step!.ran = { at, ...did };
      const h = x.plan!;
      h.lastStepAt = at;
      if (pos !== undefined) Object.assign(h, { positionId: pos?.position_id ?? null, entry: pos?.entry ?? null });
      logged(x, at, `${n.title}: ${did.words}`, [stepWords(s, h), ...(did.note ? [did.note] : [])]);
      return { text: `"${n.title}" is done: ${did.words}.` };
    });
  }

  const errors: string[] = [];
  for (const row of await store.index()) {
    if (!row.plan || row.plan === "ended") continue;
    try {
      await one(row.id);
    } catch (e) {
      errors.push(`${row.id}: ${words(e)}`);
    }
  }
  if (errors.length) throw new Error(errors.join("; "));
}
