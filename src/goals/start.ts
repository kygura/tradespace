// Starts a plan on the paper account (docs/plans.md): the one way in, for a plan asked for in words (plan_write) and for
// one a view suggested (src/desk/drafts.ts).
import { runnerAlive } from "../algo/store.ts";
import { proprPositions, Refused, type TradeCtx } from "../core/propr.ts";
import { InputError } from "../core/risk.ts";
import { PAPER_ID, paperCtx } from "../paper/index.ts";
import { loadAssets } from "../watch/assets.ts";
import { checkStories } from "../desk/stories.ts";
import { planHolding, tryNow } from "./carry.ts";
import type { GoalAuthor } from "./contract.ts";
import { parseNarrativeSlugs, type PlanHead } from "./plan.ts";
import { goalService, planWords } from "./service.ts";

export const trackedCoins = async (c: Pick<TradeCtx, "env" | "fetch">): Promise<string[]> => (await loadAssets(c.env, c.fetch ?? fetch)).map((x) => x.symbol);

export async function startPlan(c: TradeCtx, plan: Record<string, unknown>, author: GoalAuthor, view?: PlanHead["view"]) {
  const coin = String(plan.coin ?? "").trim().toUpperCase();
  const tracked = await trackedCoins(c);
  if (!tracked.includes(coin)) throw new InputError(`coin: the watch doesn't follow ${coin || "that"}, so no step would ever come. It follows ${tracked.join(", ")}.`);
  // One a view suggested was checked when it was written. A narrative that is over since doesn't stop it.
  if (!view) await checkStories(c.env, c.fetch ?? fetch, parseNarrativeSlugs(plan.narratives), coin);
  const p = paperCtx(c);
  if (!(await runnerAlive(p))) throw new Refused("The server's order loop is off, so nothing would carry this out.");
  const { positions = [] } = (await proprPositions(p, PAPER_ID)) as { positions?: Array<{ symbol: string; side: string; position_id: string; entry: number }> };
  // A plan that starts with something other than opening is about the trade already there, unless another plan has it.
  const first = (Array.isArray(plan.steps) ? plan.steps[0] : null) as { do?: { act?: unknown } } | null;
  const there = first?.do?.act === "open" ? undefined : positions.find((x) => x.symbol === coin && x.side === plan.side);
  const other = there && (await planHolding(c.kv, there.position_id));
  if (other) throw new InputError(`The ${coin} ${plan.side} open on paper belongs to "${other.title}" (${other.id}): change that plan instead.`);
  const mine = there;
  const doc = await goalService(c.kv, c.now ?? Date.now).createPlan(plan, author, { account: PAPER_ID, open: mine ? { positionId: mine.position_id, entry: mine.entry } : null, ...(view ? { view } : {}), key: c.caller?.keyId });
  return { status: "running", paper: true, ...planWords(doc), if_it_ran_now: await tryNow(c.kv, p, doc), ...(mine ? { note: `It takes over the ${coin} ${plan.side} already open on paper.` } : {}) };
}
