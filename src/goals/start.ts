// Starts a plan on the paper account (docs/plans.md): the one way in, for a plan asked for in words (plan_write) and for
// one a view suggested (src/desk/drafts.ts).
import { runnerAlive } from "../algo/store.ts";
import { proprPositions, Refused, type TradeCtx } from "../core/propr.ts";
import { InputError } from "../core/risk.ts";
import { PAPER_ID, paperCtx } from "../paper/index.ts";
import { loadAssets } from "../watch/assets.ts";
import { tryNow } from "./carry.ts";
import type { GoalAuthor } from "./contract.ts";
import type { PlanHead } from "./plan.ts";
import { goalService, planWords } from "./service.ts";

export const trackedCoins = async (c: Pick<TradeCtx, "env" | "fetch">): Promise<string[]> => (await loadAssets(c.env, c.fetch ?? fetch)).map((x) => x.symbol);

export async function startPlan(c: TradeCtx, plan: Record<string, unknown>, author: GoalAuthor, view?: PlanHead["view"]) {
  const coin = String(plan.coin ?? "").trim().toUpperCase();
  const tracked = await trackedCoins(c);
  if (!tracked.includes(coin)) throw new InputError(`coin: the watch doesn't follow ${coin || "that"}, so no step would ever come. It follows ${tracked.join(", ")}.`);
  const p = paperCtx(c);
  if (!(await runnerAlive(p))) throw new Refused("The server's order loop is off, so nothing would carry this out.");
  const { positions = [] } = (await proprPositions(p, PAPER_ID)) as { positions?: Array<{ symbol: string; side: string; position_id: string; entry: number }> };
  const mine = positions.find((x) => x.symbol === coin && x.side === plan.side);
  const doc = await goalService(c.kv, c.now ?? Date.now).createPlan(plan, author, { account: PAPER_ID, open: mine ? { positionId: mine.position_id, entry: mine.entry } : null, ...(view ? { view } : {}) });
  return { status: "running", paper: true, ...planWords(doc), if_it_ran_now: await tryNow(p, doc), ...(mine ? { note: `It takes over the ${coin} ${plan.side} already open on paper.` } : {}) };
}
