// The weekly journal review: the numbers come from pure code (src/research/numbers.ts); Claude reads them plus the
// week's trades, plans and notes and writes findings with evidence, what to keep doing and what to change. No tools.
import { computeRows } from "../journal/engine.ts";
import { limitsNow } from "../journal/limits.ts";
import { readCooldown } from "../journal/cooldown.ts";
import type { Journal } from "../journal/store.ts";
import { userTheses } from "../thesis/legacy.ts";
import { newId } from "../journal/util.ts";
import type { MarketRegime } from "../regime.ts";
import { FALLBACK_BETA, MAX_TOKENS, ResearchError, cachedSystem, runToJson, strings, type MessagesStream } from "./claude.ts";
import { againstThesis, lossClusters, researchStance, reviewNumbers, reviewWeek, weekTrades } from "./numbers.ts";
import type { Finding, ReviewNumbers, WeeklyReview } from "./types.ts";

export const REVIEW_SYSTEM = `You review one week of a discretionary crypto perps trader's journal. He trades prop-firm accounts and keeps a calm desk: every order starts as a written plan with a stop, risk is capped per trade, and a stop-out starts a cooldown.

The user turn is JSON:
- numbers: the week's figures, computed by code from the journal. R is profit or loss in units of the risk taken; win_rate is a fraction. by_coin and by_weekday group closed trades; by_research groups closed trades by the stance Claude's research took on the plan they came from (supports, challenges, mixed; none when the trade had no researched plan); against_thesis are trades taken against his own written thesis; plans counts plans written, placed and refused by the checks; stop_outs and overrides (entries logged against the gate) count rule friction.
- clusters: how losses bunched together (longest losing streak, losses entered within 24 hours of the previous loss).
- trades: the week's closed trades with entry, stop, target, exit, R, P&L %, the gate's verdict and his notes.
- plans: the week's written plans with their status, the reasons a refused one was refused, and notes.
- theses: his written theses per coin. regime: the regime headline at review time, for context only.

Write:
- findings: 2 to 5, each with a short title, a detail of 1 to 3 sentences, and evidence lines that quote the exact numbers or name the trades (coin, side, date, R) they rest on.
- keep_doing: habits the numbers show working. change: concrete adjustments to his own process (planning, stops, sizing rules, timing, cooldown discipline), each tied to a finding.

Rules:
- Reason only from the numbers and trades given. Do not bring in market news, prices or events from outside this data, and do not invent trades or figures.
- Once the sample allows it (a few trades in both the challenges and the supports groups), say whether trades the research challenged did worse than the ones it supported; with fewer, leave it out or say it is too early to tell.
- With few trades, say the sample is small and keep conclusions tentative. With no trades, say so plainly and keep the lists short or empty.
- No market calls and no buy or sell suggestions. Calm, plain, specific wording; no exclamation marks, no praise or blame language.
Reply with the JSON object only.`;

export const REVIEW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["findings", "keep_doing", "change"],
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "detail", "evidence"],
        properties: { title: { type: "string" }, detail: { type: "string" }, evidence: { type: "array", items: { type: "string" } } },
      },
    },
    keep_doing: { type: "array", items: { type: "string" } },
    change: { type: "array", items: { type: "string" } },
  },
} as const;

export type ReviewInput = { numbers: ReviewNumbers; clusters: ReturnType<typeof lossClusters>; trades: unknown[]; plans: unknown[]; theses: unknown[]; regime: string | null };

/** The week's numbers and the data Claude reads, from the stored journal. */
export async function reviewInput(journal: Journal, now: number, regimeArg?: MarketRegime | null, weekStart = reviewWeek(now)): Promise<ReviewInput> {
  const [d, meta, cd] = await Promise.all([journal.read(), journal.meta(), readCooldown(journal.kv, now)]);
  const regime = regimeArg !== undefined ? regimeArg : (meta.regime?.m ?? null);
  const rows = computeRows(d, limitsNow(d.gate, now));
  const theses = await userTheses(journal.kv, d.theses);
  const numbers = reviewNumbers(rows, d.plans, cd, theses, weekStart);
  const closed = weekTrades(rows, weekStart);
  const a = Date.parse(weekStart + "T00:00:00Z");
  const plans = d.plans.filter((p) => {
    const t = Date.parse(p.created);
    return t >= a && t < a + 7 * 86_400_000;
  });
  return {
    numbers,
    clusters: lossClusters(closed),
    trades: closed.map((r) => ({
      coin: r.pair,
      side: r.side,
      account: r.account,
      opened: r.opened,
      closed: r.closed,
      entry: r.entry,
      stop: r.stop,
      target: r.target,
      exit: r.exit,
      planned_rr: r.planned_rr,
      r: r.realized_r,
      pnl_pct: r.pnl_pct,
      from_plan: !!r.plan_id,
      gate: r.gate ? { verdict: r.gate.verdict, override: r.gate.override, regime: r.gate.regime } : null,
      against_thesis: againstThesis(r, theses),
      research: researchStance(r, d.plans),
      flags: r.flags,
      note: r.note,
    })),
    plans: plans.map((p) => ({ coin: p.pair, side: p.side, created: p.created, status: p.status, rungs: p.ladder.length, stop: p.stop, target: p.target, refused_for: p.status === "refused" ? p.checks.blocks.slice(0, 6) : [], note: p.note, research: p.research_status === "done" && p.research ? { stance: p.research.stance, summary: p.research.summary } : null })),
    theses: theses.map((t) => ({ coin: t.coin, bias: t.bias, text: t.text, invalidation: t.invalidation, review_by: t.review_by })),
    regime: regime?.headline ?? null,
  };
}

export type ReviewDeps = { call: MessagesStream; model: string; now: number };

export async function writeReview(input: ReviewInput, deps: ReviewDeps): Promise<WeeklyReview> {
  const r = await runToJson(deps.call, {
    model: deps.model,
    max_tokens: MAX_TOKENS,
    betas: [FALLBACK_BETA],
    fallbacks: "default",
    system: cachedSystem(REVIEW_SYSTEM),
    output_config: { effort: "high", format: { type: "json_schema", schema: REVIEW_SCHEMA as unknown as Record<string, unknown> } },
    messages: [{ role: "user", content: JSON.stringify(input) }],
  });
  return {
    id: newId(),
    created: new Date(deps.now).toISOString(),
    model: deps.model,
    numbers: input.numbers,
    ...buildReview(r.raw),
    usage: { input_tokens: r.usage.input_tokens, output_tokens: r.usage.output_tokens },
  };
}

/** Claude's JSON as the review's written part. */
export function buildReview(raw: unknown): Pick<WeeklyReview, "findings" | "keep_doing" | "change"> {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const findings: Finding[] = (Array.isArray(o.findings) ? (o.findings as Array<Record<string, unknown>>) : [])
    .filter((f) => f && typeof f.title === "string" && f.title.trim())
    .slice(0, 8)
    .map((f) => ({ title: String(f.title).trim().slice(0, 200), detail: typeof f.detail === "string" ? f.detail.trim().slice(0, 1200) : "", evidence: strings(f.evidence, 8, 400) }));
  if (!Array.isArray(o.findings)) throw new ResearchError("Claude's review had no findings list.", "bad_output");
  return { findings, keep_doing: strings(o.keep_doing, 8, 400), change: strings(o.change, 8, 400) };
}
