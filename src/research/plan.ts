// Plan research (docs/research-spec.md, "Change: no on-demand note, research per plan"): after a plan is written, Claude
// researches that one coin and side with web search and the desk's data (regime, Hyperliquid funding / OI / 24 h move,
// his thesis, the plan's ladder, stop, target and note) and answers in a fixed shape. Advice only: it never blocks,
// never changes the checks, never delays placing.
//
// Once per plan, tracked on the plan itself: research_status "none" → "running" → "done" | "failed". A failed plan can
// be tried once more (two attempts in all). A "running" one older than 6 minutes counts as failed (the request died).
// Same machinery as the note (src/research/note.ts): streamed call, web search, structured output with the two-call
// fallback, and only URLs that came back from the search kept as sources.
import { apiKey, outOfCredit } from "../ask/backend.ts";
import { regimeFit } from "../journal/regime.ts";
import { thesisStale, type Thesis } from "../journal/thesis.ts";
import { userTheses } from "../thesis/legacy.ts";
import type { Plan } from "../journal/plan.ts";
import type { RegimeFit } from "../journal/engine.ts";
import type { Side } from "../journal/firms.ts";
import { hlContexts } from "../sources/hyperliquid.ts";
import { regimeRow } from "../feed.ts";
import type { Report } from "../types.ts";
import { ResearchError, researchModel, sdkStream, strings, type MessagesStream } from "./claude.ts";
import { marketLine, regimeRead, type MarketLine } from "./context.ts";
import { normUrl, searchToJson, type WebSearchTool } from "./note.ts";
import type { ResearchDeps } from "./run.ts";
import { LOCK_STALE_MS } from "./store.ts";
import type { PlanResearch, PlanResearchStatus, ResearchStance, Source } from "./types.ts";

export const PLAN_RESEARCH_MAX_ATTEMPTS = 2;
/** A "running" plan research older than this counts as failed. */
export const PLAN_RESEARCH_STALE_MS = LOCK_STALE_MS;
export const NO_THESIS = "No thesis for this coin.";
export const STALE_ERROR = "Research stopped without an answer (nothing came back within 6 minutes).";

const NEVER_CAME = "Claude never answered.";

export const PLAN_SEARCH: WebSearchTool = { type: "web_search_20260209", name: "web_search", max_uses: 5 };

export const PLAN_SYSTEM = `You research one written trade plan for a discretionary crypto perps trader who trades prop-firm accounts. The desk's rule is calm: research informs his plan; it never places, changes or cancels it, and it describes the plan and the facts, not the market's urgency.

The user turn is the plan and the desk's data as JSON:
- coin, side: the plan's coin and direction.
- plan: his ladder of entries (price, size), the average entry, stop, target, reward to risk at full fill, the stop's loss as % of the account, the plan's status (draft, placed or refused) and his own note: his reasons for the trade.
- thesis: his own written thesis for the coin (bias, text, invalidation price, review_by date, when he last updated it; stale = past its review date), or null when he has not written one.
- regime: the higher-timeframe market read and this coin's own read; regime_limits is the risk multiplier and leverage cap the structure sets, the same for both sides, and is no opinion on the plan's side; regime_note says why the regime is missing, if it is.
- market: Hyperliquid mark price, 24 h move %, funding (annualized %), open interest and 24 h volume for the coin; market_note says why it is missing, if it is.

What to do:
1. Search the web for news and scheduled catalysts for this coin from about the last week and the coming week: listings, unlocks, upgrades, governance votes, exchange or regulatory events, macro dates. You have up to 5 searches.
2. Answer:
   - summary: 2 to 3 plain sentences on the setup as it stands.
   - since_thesis: what changed since his thesis was written (its updated date), in 1 to 3 sentences. When thesis is null, write exactly "${NO_THESIS}"
   - against: up to 4 concrete, checkable things that would show the plan is wrong, beyond the stop being hit: a level lost or reclaimed, a dated event, a shift in funding or open interest.
   - positioning: one or two sentences on whether funding and open interest lean with or against this side, from the market data.
   - stance: your read of the plan relative to his own reasons (his note and his thesis): "supports" when what you found backs those reasons, "challenges" when it cuts against them, "mixed" when it does both or there is too little to say.
   - source_urls: the URLs, copied exactly from your search results, that support the answer.

Rules:
- Cite only pages that appeared in your search results, by their exact URL. Never invent a source, a number, a date or an event. When you found nothing relevant, start the summary with "No news found.", base the rest on the desk data, and leave source_urls empty.
- No financial advice. Do not tell him to buy, sell, enter, exit, add, cut, size anything or move his stop, and do not predict prices as certainties. Compare what you found with his own reasons and leave the decision to his written plan.
- Calm wording: no urgency or hype words ("act now", "don't miss", "urgent", "breaking", "explosive", "massive", "moon", "crash"), no exclamation marks, no countdowns.
- Use the desk's numbers as given and say when a piece of desk data is missing.`;

export const PLAN_CONVERT_SYSTEM = `You convert research notes on one trade plan into a fixed JSON shape. Keep the notes' wording, tone and facts; add nothing that is not in them. summary is 2 to 3 sentences; since_thesis is "${NO_THESIS}" when has_thesis is false; against has at most 4 lines; positioning is one or two sentences; stance is "supports", "challenges" or "mixed" ("mixed" when the notes don't say); source_urls are only URLs from the sources list, copied exactly. If the notes found no news, the summary starts with "No news found." and source_urls is empty. Reply with the JSON object only.`;

export const PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "since_thesis", "against", "positioning", "stance", "source_urls"],
  properties: {
    summary: { type: "string" },
    since_thesis: { type: "string" },
    against: { type: "array", items: { type: "string" } },
    positioning: { type: "string" },
    stance: { type: "string", enum: ["supports", "challenges", "mixed"] },
    source_urls: { type: "array", items: { type: "string" } },
  },
} as const;

export type PlanContext = {
  now: string;
  coin: string;
  side: Side;
  plan: {
    account: string;
    created: string;
    status: Plan["status"];
    ladder: Plan["ladder"];
    avg_entry: number | null;
    stop: number | null;
    target: number | null;
    /** Share of the position closed at each target, when there are several. */
    targets?: Plan["targets"];
    rr: number | null;
    risk_pct: number | null;
    note: string;
  };
  thesis: (Thesis & { stale: boolean }) | null;
  regime: Record<string, unknown> | null;
  regime_limits: RegimeFit | null;
  regime_note: string | null;
  market: MarketLine | null;
  market_note: string | null;
};

type Env = Record<string, string | undefined>;

/** The desk's data for one plan. Never throws for a missing piece: it comes back null with the reason. */
export async function gatherPlanContext(plan: Plan, deps: Pick<ResearchDeps, "env" | "journal" | "hlContextsFn" | "readRegimeFn">, now: number): Promise<PlanContext> {
  const [d, meta] = await Promise.all([deps.journal.read(), deps.journal.meta()]);
  const reg = await regimeRead(meta.regime, { env: deps.env as Env, now, readRegimeFn: deps.readRegimeFn });
  const m = reg?.m ?? null;
  const row = m ? regimeRow({ regime: m } as Report) : null;
  const t = (await userTheses(deps.journal.kv, d.theses)).find((x) => x.coin === plan.pair) ?? null;

  let market: MarketLine | null = null;
  let market_note: string | null = null;
  try {
    const c = (await (deps.hlContextsFn ?? hlContexts)()).find((x) => x.coin === plan.pair);
    if (c) market = marketLine(plan.pair, c);
    else market_note = `${plan.pair} is not listed on Hyperliquid.`;
  } catch (e) {
    market_note = `Hyperliquid read failed: ${e instanceof Error ? e.message : String(e)}`;
  }

  const math = plan.checks?.math ?? null;
  return {
    now: new Date(now).toISOString(),
    coin: plan.pair,
    side: plan.side,
    plan: {
      account: plan.account,
      created: plan.created,
      status: plan.status,
      ladder: plan.ladder,
      avg_entry: math?.avgEntry ?? null,
      stop: plan.stop,
      target: plan.target,
      ...(plan.targets ? { targets: plan.targets } : {}),
      rr: math?.rrFull ?? null,
      risk_pct: math?.lossPct != null ? Math.round(math.lossPct * 1000) / 1000 : null,
      note: plan.note,
    },
    thesis: t ? { ...t, stale: thesisStale(t, now) } : null,
    regime: row ? { asOf: row.asOf, headline: row.headline, label: row.label, zone: row.zone, changeRisk: row.changeRisk, stance: row.stance, cycle: row.cycle, coin: row.assets[plan.pair] ?? null } : null,
    regime_limits: regimeFit(m, plan.pair),
    regime_note: m ? null : (reg?.error ?? "no regime read yet"),
    market,
    market_note,
  };
}

const STANCES: readonly ResearchStance[] = ["supports", "challenges", "mixed"];

/** Claude's JSON as a PlanResearch body: sources limited to the cited URLs that really came back from the search. */
export function buildPlanResearch(raw: unknown, found: Source[], ctx: PlanContext): Omit<PlanResearch, "created" | "model" | "usage"> {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const str = (x: unknown, max: number) => (typeof x === "string" ? x.trim().slice(0, max) : "");
  const summary = str(o.summary, 1200);
  if (!summary) throw new ResearchError("Claude's plan research had no summary.", "bad_output");
  const byUrl = new Map(found.map((s) => [normUrl(s.url), s]));
  const seen = new Set<string>();
  const sources: Source[] = [];
  for (const u of strings(o.source_urls, 20, 2000)) {
    const k = normUrl(u);
    const s = byUrl.get(k);
    if (!s || seen.has(k)) continue;
    seen.add(k);
    sources.push(s);
  }
  return {
    summary,
    since_thesis: ctx.thesis ? str(o.since_thesis, 1200) || "Nothing found that bears on the thesis." : NO_THESIS,
    against: strings(o.against, 4, 400),
    positioning: str(o.positioning, 800),
    stance: STANCES.includes(o.stance as ResearchStance) ? (o.stance as ResearchStance) : "mixed",
    sources,
  };
}

export type PlanResearchDeps = { call: MessagesStream; model: string; now: number };

/** Researches one plan from its gathered context. Throws ResearchError on refusal, cut-off or unusable output. */
export async function writePlanResearch(ctx: PlanContext, deps: PlanResearchDeps): Promise<PlanResearch> {
  const r = await searchToJson(
    {
      system: PLAN_SYSTEM,
      schema: PLAN_SCHEMA as unknown as Record<string, unknown>,
      user: JSON.stringify(ctx),
      search: PLAN_SEARCH,
      effort: "medium",
      textAsk: "Write the research as plain text: summary, what changed since the thesis, what would prove the plan wrong, positioning, your stance (supports, challenges or mixed), and the source URLs.",
      convertSystem: PLAN_CONVERT_SYSTEM,
      convertInput: (sources, notes) => ({ coin: ctx.coin, side: ctx.side, has_thesis: !!ctx.thesis, sources, notes }),
    },
    deps,
  );
  return { created: new Date(deps.now).toISOString(), model: deps.model, ...buildPlanResearch(r.raw, r.sources, ctx), usage: r.usage };
}

// ---------- the plan's research state ----------

const startedAt = (p: Plan) => (p.research_started ? Date.parse(p.research_started) : NaN);

/** "running" older than 6 minutes (or with no start time) reads as "failed". */
export function researchStatus(p: Plan, now: number): PlanResearchStatus {
  if (p.research_status !== "running") return p.research_status;
  const until = p.research_until ? Date.parse(p.research_until) : NaN;
  if (Number.isFinite(until)) return now < until ? "running" : "failed";
  const at = startedAt(p);
  return Number.isFinite(at) && now - at < PLAN_RESEARCH_STALE_MS ? "running" : "failed";
}

/** The plan as the desk sees it: a stale "running" shown as "failed" with the reason. */
export function planView(p: Plan, now: number): Plan {
  const s = researchStatus(p, now);
  return s === p.research_status ? p : { ...p, research_status: s, research_error: p.research_error ?? (p.research_until ? NEVER_CAME : STALE_ERROR) };
}

/** Why this plan can't be researched now (status code and message), or null when it can. */
export function researchBlocked(p: Plan, now: number): { status: 400 | 409; error: string } | null {
  const s = researchStatus(p, now);
  if (s === "running") return { status: 409, error: "This plan is already being researched." };
  if (s === "done") return { status: 409, error: "This plan has been researched already." };
  if (s === "failed" && p.research_attempts >= PLAN_RESEARCH_MAX_ATTEMPTS) return { status: 409, error: `Research failed ${PLAN_RESEARCH_MAX_ATTEMPTS} times for this plan; it won't be tried again.` };
  if (!p.pair) return { status: 400, error: "This plan has no coin to research." };
  return null;
}

export type PlanResearchOutcome =
  | { kind: "missing" }
  | { kind: "blocked"; status: 400 | 409; error: string }
  | { kind: "done"; plan: Plan }
  | { kind: "failed"; plan: Plan | null; error: string; /** The API account has no credits and the routine can be asked instead. */ handOver: boolean };

type Claim = { kind: "claimed"; plan: Plan } | { kind: "missing" } | { kind: "blocked"; status: 400 | 409; error: string };

/** Marks the plan as being researched, unless it can't be now. `until`: when this attempt counts as failed. */
export async function claimPlan(id: string, journal: ResearchDeps["journal"], now: number, until: string | null = null): Promise<Claim> {
  const missing = Symbol("missing");
  const claimed = await journal.update((d) => {
    const x = d.plans.find((y) => y.id === id);
    if (!x) return missing;
    const block = researchBlocked(x, now);
    if (block) return block;
    x.research_status = "running";
    x.research_error = null;
    x.research_attempts = (x.research_attempts ?? 0) + 1;
    x.research_started = new Date(now).toISOString();
    x.research_until = until;
    return structuredClone(x);
  });
  if (claimed === missing) return { kind: "missing" };
  return "error" in claimed ? { kind: "blocked", ...claimed } : { kind: "claimed", plan: claimed };
}

/** Writes how the attempt that began at `started` ended: the research, or why there is none. Left alone if a later
 * attempt took the plan over; null when the plan is gone. */
export function finishPlan(id: string, started: string | null, journal: ResearchDeps["journal"], end: { research: PlanResearch } | { error: string; /** The attempt never began, so it is not one of the two. */ uncounted?: boolean }): Promise<Plan | null> {
  return journal.update((d) => {
    const x = d.plans.find((y) => y.id === id);
    if (!x) return null;
    if (x.research_started !== started) return structuredClone(x);
    if ("research" in end) x.research = end.research;
    x.research_status = "research" in end ? "done" : "failed";
    x.research_error = "research" in end ? null : end.error.slice(0, 500);
    x.research_until = null;
    if ("error" in end && end.uncounted) x.research_attempts = Math.max(0, x.research_attempts - 1);
    return structuredClone(x);
  });
}

/** Claim the plan (status running), research it, write the result (done) or the reason (failed). The Claude call runs
 * outside the journal's change chain, so the desk keeps working while it runs. */
export async function researchPlan(id: string, deps: ResearchDeps & { /** The routine may take over. */ fallback?: boolean }, now = Date.now()): Promise<PlanResearchOutcome> {
  const claim = await claimPlan(id, deps.journal, now);
  if (claim.kind !== "claimed") return claim;
  const claimed = claim.plan;
  const finish = (end: Parameters<typeof finishPlan>[3]) => finishPlan(id, claimed.research_started, deps.journal, end);

  try {
    const call = deps.messagesStream ?? sdkStream(apiKey(deps.env) ?? "", { kv: deps.journal.kv, env: deps.env });
    const ctx = await gatherPlanContext(claimed, deps, now);
    const research = await writePlanResearch(ctx, { call, model: researchModel(deps.env), now: Date.now() });
    const plan = await finish({ research });
    return plan ? { kind: "done", plan } : { kind: "missing" };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    // Nothing was tried when the account can't pay: the routine takes this attempt over (src/journal/app.ts).
    const handOver = !!deps.fallback && outOfCredit(e);
    const plan = await finish({ error, uncounted: handOver }).catch(() => null);
    return { kind: "failed", plan, error, handOver };
  }
}
