// The Setups page's one read (docs/setups.md): the two views and everything that follows from them. Each kind stays in the
// store that runs it; nothing here is stored, and nothing here acts.
import { goalService, viewOf, type GoalView } from "../goals/service.ts";
import type { Kv } from "../journal/store.ts";
import { PAPER_ID, paperKv } from "../paper/kv.ts";
import { standing, type Standing } from "../say/waiting.ts";
import { readDrafts, type DraftView } from "./drafts.ts";
import { readFrames, type Frame, type FrameView } from "./frames.ts";
import { listInbox, readInbox, type ManualSetup } from "./inbox.ts";

export type { DraftView };
/** A plan as a row needs it. Its page reads the whole goal. */
export type PlanRow = Pick<GoalView, "goal" | "nodes" | "plan" | "plain" | "due">;
export type WaitingRow = Pick<Standing, "id" | "created" | "expires" | "account" | "text" | "words" | "when" | "coin" | "saw" | "positionId">;
export interface Board {
  at: string;
  views: FrameView[];
  setups: ManualSetup[];
  plans: PlanRow[];
  drafts: DraftView[];
  waiting: WaitingRow[];
}

export async function readBoard(kv: Kv, cadence: Record<Frame, number>, now: number): Promise<Board> {
  const goals = goalService(kv, () => now);
  const [views, inbox, rows, drafts, real, paper] = await Promise.all([readFrames(kv, cadence, now), readInbox(kv), goals.list(), readDrafts(kv, now), standing(kv), standing(paperKv(kv, PAPER_ID))]);
  const docs = await Promise.all(rows.filter((r) => r.plan).map((r) => goals.store.read(r.id)));
  return {
    at: new Date(now).toISOString(),
    views,
    setups: listInbox(inbox, { state: "all", limit: 300 }).items,
    plans: docs.filter((d) => d?.plan).map((d) => {
      const { goal, nodes, plan, plain, due } = viewOf(d!, now);
      return { goal, nodes, plan, plain, due };
    }),
    drafts,
    waiting: [...paper, ...real].map(({ id, created, expires, account, text, words, when, coin, saw, positionId }) => ({ id, created, expires, account, text, words, when, coin, saw, positionId })),
  };
}
