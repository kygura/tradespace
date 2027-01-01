// One pass of the algo loop (src/server/main.ts): the real accounts' algos, then the paper account's, each in its own store.
// Before them, the waiting instructions whose moment has come (src/say/standing.ts): done on paper, asked for on a real account.
import { keyGate, tellBudgets } from "../agent/key-limits.ts";
import { settleTrades } from "../agent/trades.ts";
import { tradeClient } from "../exec/client.ts";
import type { TradeCtx } from "../core/propr.ts";
import { paperCtx } from "../paper/index.ts";
import { askForPlan } from "../orders/screen.ts";
import { runPlan } from "../say/index.ts";
import { carryOutStanding, type Act } from "../say/standing.ts";
import { cachedEvents, loadEvents } from "../intel/events.ts";
import { carryOutPlans } from "../goals/carry.ts";
import { tickAlgos } from "./run.ts";
import { BEAT_KEY } from "./store.ts";

/** The plans (docs/plans.md) are looked at this often: their steps come from the watch, every few minutes. */
const PLANS_EVERY_MS = 30_000;
const plansAt = new WeakMap<object, number>();
/** The event calendar, kept between passes: a clip does not wait for GitHub each time. */
const calendars = new WeakMap<object, ReturnType<typeof cachedEvents>>();
/** What the agents' trades made is read this often (src/agent/trades.ts). */
const RESULTS_EVERY_MS = 60_000;
const resultsAt = new WeakMap<object, number>();

/** Only for the paper account's own context. */
const actOnPaper: Act = async (c, plan) => {
  if (!c.paper) throw new Error("not the paper account: nothing sent");
  const r = (await runPlan(c, plan, false)) as { status?: string };
  return { outcome: "done", why: `Paper: ${r.status ?? "sent"}.` };
};

export async function algoPass(ctx: TradeCtx, log?: (m: string) => void): Promise<{ real: number; paper: number }> {
  const barred = await keyGate(ctx.kv, (ctx.now ?? Date.now)());
  const events = calendars.get(ctx.kv) ?? cachedEvents(ctx.env, ctx.now, (env) => loadEvents(env, ctx.fetch));
  calendars.set(ctx.kv, events);
  const errors: string[] = [];
  const one = async (c: TradeCtx, what: string) => {
    try {
      await carryOutStanding(c, c.paper ? actOnPaper : askForPlan).catch((e) => errors.push(`${what}, waiting instructions: ${e instanceof Error ? e.message : String(e)}`));
      await c.kv.set(BEAT_KEY, (ctx.now ?? Date.now)());
      return await tickAlgos(c, { auditKv: ctx.kv, barred, log, events });
    } catch (e) {
      errors.push(`${what}: ${e instanceof Error ? e.message : String(e)}`);
      return 0;
    }
  };
  const real = await one(ctx, "real accounts");
  // Paper never waits for, or fails with, the real ones.
  const paper = await one(paperCtx(ctx), "paper");
  const now = (ctx.now ?? Date.now)();
  if (!(now - (plansAt.get(ctx.kv) ?? -Infinity) < PLANS_EVERY_MS)) {
    plansAt.set(ctx.kv, now);
    await carryOutPlans(ctx.kv, { ...paperCtx(ctx), caller: { keyId: "plan", name: "Plan" } }).catch((e) => errors.push(`plans: ${e instanceof Error ? e.message : String(e)}`));
  }
  if (!(now - (resultsAt.get(ctx.kv) ?? -Infinity) < RESULTS_EVERY_MS)) {
    resultsAt.set(ctx.kv, now);
    const failed = (e: unknown) => void errors.push(`agents' results: ${e instanceof Error ? e.message : String(e)}`);
    for (const c of [paperCtx(ctx), ctx]) {
      const client = tradeClient(c.env, c.fetch ?? fetch, c.kv);
      if (client) await settleTrades(c.kv, client, now).catch(failed);
    }
    await tellBudgets(ctx.kv, now).catch(failed);
  }
  if (errors.length) throw new Error(errors.join("; "));
  return { real, paper };
}
