// The Plans page's one read (docs/setups.md): the market-wide facts, and each coin with its own research and everything that follows from it. Each kind stays in the
// store that runs it; nothing here is stored, and nothing here acts.
import type { Narrative } from "../watch/narratives.ts";
import type { PaperBook } from "../paper/book.ts";
import { BOOK_KEY } from "../paper/venue.ts";
import { listTheses } from "../thesis/ledger.ts";
import { ThesisStore } from "../thesis/store.ts";
import type { ThesisStance } from "../thesis/contract.ts";
import { nextStep } from "../goals/plan.ts";
import { goalService, viewOf, type GoalView } from "../goals/service.ts";
import type { Kv } from "../journal/store.ts";
import { PAPER_ID, paperKv } from "../paper/kv.ts";
import { standing, type Standing } from "../say/waiting.ts";
import { readDrafts, type DraftView } from "./drafts.ts";
import { FRAMES, readFrames, readSource, type Frame, type FrameView, type SourceView } from "./frames.ts";
import { readData, readLooked, type AssetData } from "./hydrate.ts";
import type { Bias } from "./levels.ts";
import { biasOf, readResearch, researchRules, researchView, type ResearchView } from "./research.ts";
import { storyOn, type Story } from "./stories.ts";
import { viewOfChart } from "./views.ts";
import { listInbox, LIVE_STATES, readInbox, type ManualSetup } from "./inbox.ts";

export type { DraftView };
/** A plan as a row needs it. Its page reads the whole goal. */
export type PlanRow = Pick<GoalView, "goal" | "nodes" | "plan" | "plain" | "due">;
export type WaitingRow = Pick<Standing, "id" | "created" | "expires" | "account" | "text" | "words" | "when" | "coin" | "saw" | "positionId">;
/** One coin of the tree: what the two views, the narratives and the ledger say of it, and the trade that has it. */
export interface AssetInfo {
  coin: string;
  /** The bias of the coin's own research on each view; null when it has none, or none young enough to count. */
  views: Record<Frame, Bias | null>;
  research: Record<Frame, ResearchView | null>;
  /** What the last run measured on it, and when it last held the research against that. */
  data?: (AssetData & { at: string }) | null;
  looked?: string | null;
  /** The open ones on it, and any over since that a live setup says it comes from. */
  narratives: Story[];
  thesis: ThesisStance | null;
  /** The paper account's trade on it, and the plan whose trade it is. An account holds one trade a coin. */
  trade: { side: "long" | "short"; positionId: string; plan: { id: string; title: string } | null } | null;
}
export interface Board {
  at: string;
  /** The facts every coin's research reads. */
  views: FrameView[];
  /** The Glassnode read those facts lean on, or why there is none. */
  glassnode?: SourceView;
  assets: AssetInfo[];
  setups: ManualSetup[];
  plans: PlanRow[];
  drafts: DraftView[];
  waiting: WaitingRow[];
}

export async function readBoard(kv: Kv, cadence: Record<Frame, number>, now: number, narratives: readonly Narrative[] = [], rules = researchRules({})): Promise<Board> {
  const goals = goalService(kv, () => now);
  const [views, glassnode, own, data, looked, inbox, rows, drafts, real, paper, book, theses] = await Promise.all([readFrames(kv, cadence, now), readSource(kv, now), readResearch(kv), readData(kv), readLooked(kv), readInbox(kv), goals.list(), readDrafts(kv, now), standing(kv), standing(paperKv(kv, PAPER_ID)), paperKv(kv, PAPER_ID).get(BOOK_KEY) as Promise<PaperBook | null>, listTheses(new ThesisStore(kv), { status: "open", limit: 500 }).then((r) => r.items)]);
  const docs = await Promise.all(rows.filter((r) => r.plan).map((r) => goals.store.read(r.id)));
  const setups = listInbox(inbox, { state: "all", limit: 300 }).items;
  const waiting = [...paper, ...real];
  const plans = docs.flatMap((d) => (d?.plan ? [{ id: d.goal.id, title: d.goal.title, plan: d.plan }] : []));
  const live = plans.filter((p) => p.plan.state !== "ended");
  const on = theses.filter((t) => t.thesis.subject.kind === "asset");
  // What each live setup says it comes from, so one that is over since still has its name.
  const named = new Set([...setups.filter((s) => LIVE_STATES.includes(s.state) || s.state === "open"), ...live.map((p) => p.plan), ...drafts.map((d) => d.goal.plan!)].flatMap((x) => (x.narratives ?? []).map((n) => `${x.coin} ${n}`)));
  const coins = new Set([
    ...Object.keys(own),
    ...setups.filter((s) => LIVE_STATES.includes(s.state) || s.state === "open").map((s) => s.coin), ...live.map((p) => p.plan.coin), ...drafts.map((d) => d.goal.plan!.coin), ...waiting.map((w) => w.coin),
    ...on.map((t) => t.thesis.subject.key), ...narratives.filter((n) => n.status === "open").flatMap((n) => n.assets.map((a) => a.symbol)), ...(book?.positions ?? []).map((p) => p.coin),
  ]);
  const assets = [...coins].sort().map((coin): AssetInfo => {
    const pos = book?.positions.find((p) => p.coin === coin);
    const plan = pos && live.find((p) => p.plan.positionId === pos.positionId);
    return {
      coin,
      views: Object.fromEntries(FRAMES.map((f) => [f, biasOf(own, coin, f, rules, now)])) as AssetInfo["views"],
      research: Object.fromEntries(FRAMES.map((f) => [f, researchView(own[coin]?.[f], f, rules, now)])) as AssetInfo["research"],
      data: data?.coins[coin] ? { ...data.coins[coin], at: data.at } : null,
      looked: looked[coin] ?? null,
      narratives: narratives.flatMap((n) => {
        const s = storyOn(n, coin);
        return s && (s.open || named.has(`${coin} ${s.slug}`)) ? [s] : [];
      }),
      thesis: on.find((t) => t.thesis.subject.key === coin)?.thesis.stance ?? null,
      trade: pos ? { side: pos.side, positionId: pos.positionId, plan: plan ? { id: plan.id, title: plan.title } : null } : null,
    };
  });
  return {
    at: new Date(now).toISOString(),
    views,
    glassnode,
    assets,
    setups,
    plans: docs.filter((d) => d?.plan).map((d) => {
      const { goal, nodes, plan, plain, due } = viewOf(d!, now);
      return { goal, nodes, plan, plain, due };
    }),
    drafts,
    waiting: waiting.map(({ id, created, expires, account, text, words, when, coin, saw, positionId }) => ({ id, created, expires, account, text, words, when, coin, saw, positionId })),
  };
}

/** The board as the model reads it: coin, view, and what stands under each. Live ones only. */
export function boardTree(b: Board) {
  const step = (g: PlanRow) => {
    const n = nextStep(g);
    return n ? `${g.plain?.does[n.id] ?? n.title}${n.checks.length ? `, when ${n.checks.map((c) => g.plain?.checks[`${n.id}.${c.id}`] ?? c.text).join(" and ")}` : ""}` : null;
  };
  const from = (x: { narratives?: string[] }) => (x.narratives?.length ? { from: x.narratives } : {});
  const plan = (g: PlanRow, kind: "plan" | "suggestion", id = g.goal.id) => {
    const p = g.plan!;
    return { id, kind, coin: p.coin, side: p.side, timeframe: p.timeframe as string | null, title: g.goal.title, stands: kind === "suggestion" ? "suggested" : p.positionId ? `${p.state}, in the trade` : p.state, next: step(g), ...from(p) };
  };
  const all = [
    ...b.plans.filter((g) => g.plan!.state !== "ended").map((g) => plan(g, "plan")),
    ...b.drafts.map((d) => plan(d.goal, "suggestion", d.id)),
    ...b.setups.filter((s) => LIVE_STATES.includes(s.state) || s.state === "open").map((s) => ({ id: s.id, kind: "setup" as const, coin: s.coin, side: s.side, timeframe: (s.timeframe ?? null) as string | null, stands: s.state === "open" ? "in the trade" : s.state, entries: s.entries, stop: s.stop, targets: s.targets, next: s.plan?.condition ?? null, ...(s.thesisId ? { thesis: s.thesisId } : {}), ...from(s) })),
  ];
  return b.assets.map((a) => {
    const under = (f: Frame | null) => all.filter((x) => x.coin === a.coin && viewOfChart(x.timeframe as never) === f).map(({ coin: _c, ...x }) => x);
    const loose = under(null);
    return { coin: a.coin, narratives: a.narratives, thesis: a.thesis, paper_trade: a.trade, htf: { bias: a.views.htf, setups: under("htf") }, ltf: { bias: a.views.ltf, setups: under("ltf") }, ...(loose.length ? { no_chart: loose } : {}) };
  });
}
