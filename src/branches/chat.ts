// Simulate chat: he describes a portfolio idea in words ("$2.5M in cash in 2025, buy BTC/ETH/HYPE levered at the
// spring low, scale out into October"), Claude turns it into 1-4 branch configs through the simulate_paths tool, the
// engine replays them on daily candles, and Claude explains the results. Same contract as hypertrade's SIMULATE mode
// (src/server/llm/sim.ts + src/server/sim/intent.ts there).
//
// Trust boundary: the tool input is Claude's output, so it is parsed by hand here (parseBranchConfig) before anything
// runs, and a bad input goes back to Claude as a tool error. Nothing here writes: saving a path is his click on
// POST /api/branches.
import type { BetaContentBlock, BetaMessageParam, BetaToolResultBlockParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { isPerp, normalizeCoins, parseBranchConfig, STABLES, type Allocation, type BranchConfig } from "./config.ts";
import { branchCoins, type loadCandles } from "./candles.ts";
import { NoPriceDataError, runBranch, type SimResult } from "./sim.ts";
import { cachedSystem, runToEnd, type MessagesStream } from "../research/claude.ts";

export const SIM_TOOL_NAME = "simulate_paths";
/** Tool rounds per question: Claude may re-run after a bad input or to add a contrasting path. */
export const MAX_TOOL_ROUNDS = 4;
export const CHAT_MAX_TOKENS = 16_000;
export const MAX_HISTORY = 20;
export const MAX_TEXT = 4000;

export type SimBranchOutcome = { name: string; config: BranchConfig; result?: SimResult; warnings: string[]; error?: string };
export type SimRun = { id: string; title: string; assumptions: string[]; branches: SimBranchOutcome[] };
/** One turn of the thread as the page keeps it. An assistant turn carries the paths it ran, so follow-ups can edit them. */
export type ChatTurn = { role: "user" | "assistant"; text: string; paths?: { name: string; config: BranchConfig }[] };

const PERP_CAVEAT = "perp legs: liquidation on daily lows/highs only, at 100% margin loss; no slippage";
const COST_CAVEAT = "no fees, no funding charged (set costs to include them)";
const fmt = (n: number) => String(Math.round(n * 100) / 100);
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const allocationJson = {
  type: "object",
  additionalProperties: false,
  required: ["coin", "weightPct"],
  properties: {
    coin: { type: "string", maxLength: 24, description: "Hyperliquid coin symbol (BTC, ETH, HYPE, ...) or USDC/USDT for cash." },
    weightPct: { type: "number", minimum: 0, description: "Percent of the portfolio's value (weights should sum to 100). For a perp leg this is the margin put up." },
    side: { type: "string", enum: ["long", "short"], description: "Default long. short makes it a perp leg. Stablecoins cannot be short." },
    leverage: { type: "number", minimum: 1, maximum: 50, description: "Default 1 (spot). Above 1 makes it a perp leg: notional = margin x leverage." },
  },
};

export const SIM_TOOL = {
  name: SIM_TOOL_NAME,
  description:
    "Run 1-4 historical portfolio simulations (branches) on daily candles and compare them. Spot or perp legs, dated entries and exits (schedule), optional rebalancing, DCA, trading fees and funding (costs) and a forward Monte Carlo scenario. Returns per-branch stats; the full curves are shown to the user separately.",
  input_schema: {
    type: "object" as const,
    additionalProperties: false,
    required: ["title", "assumptions", "branches"],
    properties: {
      title: { type: "string", maxLength: 120 },
      assumptions: { type: "array", maxItems: 12, items: { type: "string", maxLength: 300 }, description: "Every inference you made from loose wording (stack size, dates, coins, leverage...)." },
      branches: {
        type: "array",
        minItems: 1,
        maxItems: 4,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["name", "config"],
          properties: {
            name: { type: "string", maxLength: 80 },
            config: {
              type: "object",
              additionalProperties: false,
              required: ["startDate", "initialCapitalUsd", "allocations", "rebalance"],
              properties: {
                description: { type: "string" },
                startDate: { type: "string", description: "ISO date, e.g. 2025-01-01. Moved forward if a coin has no earlier price data." },
                endDate: { type: "string", description: "ISO date the replay stops on. Default today. Set it when the question is about a period (\"in 2025\")." },
                initialCapitalUsd: { type: "number", exclusiveMinimum: 0, maximum: 1e12, description: "Default 10000 when the user states no amount." },
                allocations: { type: "array", maxItems: 10, items: allocationJson, description: "Holdings from startDate until the first scheduled move. Use USDC 100 to start in cash." },
                rebalance: { type: "string", enum: ["none", "monthly", "weekly", "threshold5pct"], description: "Forced to none when dca is present." },
                schedule: {
                  type: "array",
                  maxItems: 12,
                  description:
                    "Dated moves. At the move's daily close the whole portfolio is closed (perp legs realize their PnL) and re-opened at its allocations, weights as percent of the value at that moment. An exit is a move to USDC; a partial exit keeps part of a coin and puts the rest in USDC.",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["date", "allocations"],
                    properties: {
                      date: { type: "string", description: "ISO date of the move, or the start of its window when until is set." },
                      until: { type: "string", description: "End of a window: the move fills on the day in [date, until] where ref closes lowest (at low) or highest (at high). Hindsight timing, a best case." },
                      at: { type: "string", enum: ["low", "high"], description: "Default low. low for buying a bottom, high for selling a top." },
                      ref: { type: "string", maxLength: 24, description: "Coin whose close picks the day in a window. Default BTC." },
                      allocations: { type: "array", minItems: 1, maxItems: 10, items: allocationJson },
                      note: { type: "string", maxLength: 120, description: "Short label, e.g. \"buy the April low\"." },
                    },
                  },
                },
                cashflow: {
                  type: "object",
                  additionalProperties: false,
                  required: ["amountUsd", "every"],
                  description:
                    "External money on a schedule: positive adds cash at the target weights, negative withdraws the same fraction of every holding. Continues into the projection. Return stats are then time-weighted (twrPct, CAGR, drawdown, vol) while finalValue and netFlowUsd show the wealth.",
                  properties: { amountUsd: { type: "number" }, every: { type: "string", enum: ["weekly", "monthly"] } },
                },
                rollingWindowDays: {
                  type: "integer",
                  minimum: 0,
                  maximum: 1825,
                  description: "Length of the rolling start-date windows (the same strategy started on every week of the history). Default: 365/90/30 days, whichever fits twice; 0 turns it off. Not computed for branches with a schedule.",
                },
                costs: {
                  type: "object",
                  additionalProperties: false,
                  required: ["feeBps"],
                  description:
                    "Trading costs. feeBps is charged on every traded notional (entry, rebalance, DCA, scheduled moves; a move pays only on what changes). fundingAprPct is charged daily on perp notional out of margin (longs pay a positive rate, shorts receive it); flat for the whole run.",
                  properties: { feeBps: { type: "number", minimum: 0, maximum: 500 }, fundingAprPct: { type: "number", minimum: -200, maximum: 200 } },
                },
                dca: {
                  type: "array",
                  maxItems: 8,
                  description: "Self-financed from the USDC/USDT sleeve (no new cash enters), so give USDC weight to fund it.",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["coin", "amountUsd", "every"],
                    properties: { coin: { type: "string", maxLength: 24 }, amountUsd: { type: "number", exclusiveMinimum: 0 }, every: { type: "string", enum: ["weekly", "monthly"] } },
                  },
                },
                scenario: {
                  type: "object",
                  additionalProperties: false,
                  required: ["horizonDays", "assumptions", "paths"],
                  description:
                    "Forward Monte Carlo fan from the end of the replay. method gbm (default) uses the typed assumptions and only fits unlevered long-only branches (skipped otherwise); method bootstrap resamples blocks of the branch's own simulated daily returns (assumptions may be []), so it covers perp legs, fees and funding, and needs 60 days of history. A cashflow continues into it.",
                  properties: {
                    horizonDays: { type: "integer", minimum: 1, maximum: 3650 },
                    paths: { type: "integer", minimum: 1 },
                    method: { type: "string", enum: ["gbm", "bootstrap"] },
                    blockDays: { type: "integer", minimum: 1, maximum: 90, description: "bootstrap block length, default 10" },
                    targetUsd: { type: "number", exclusiveMinimum: 0, description: "Reports the share of paths ending at or above it." },
                    assumptions: {
                      type: "array",
                      items: {
                        type: "object",
                        additionalProperties: false,
                        required: ["coin", "annualReturnPct", "annualVolPct"],
                        properties: { coin: { type: "string" }, annualReturnPct: { type: "number" }, annualVolPct: { type: "number" } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};

export const SIM_SYSTEM = `You are the desk's simulation assistant: you turn a loose portfolio idea into historical simulations for one discretionary crypto trader. You can only simulate; you never place, change or cancel anything.

Rules:
- Always call simulate_paths before quoting any number. Never compute or guess results yourself.
- Results are historical simulation on daily candles, not a forecast. Say so once, and relay each branch's warnings.
- When the idea is open-ended, run 2-3 contrasting branches in one call (for example timed vs held all along, or 2x vs 3x).
- Ask a one-line clarifying question only when no reasonable default exists; otherwise assume and proceed.
- Default to a $10,000 stack unless he states an amount. Put every inference (stack size, dates, coins, leverage) in "assumptions".
- Weights are percent of the portfolio's value and should sum to 100. A perp leg's weight is its margin; leverage multiplies the notional.
- Dates are ISO. The question carries [current time ...]; resolve "since January" or "last year" against it.
- Timed positioning ("buy the April bottom, sell in September") uses schedule: start in USDC (or the holdings before the first move), then one move per entry or exit. "Buy the bottom" of a period is a window (date..until, at low); "sell the top" is at high; a plain date otherwise. Scale out with several moves (e.g. 2/3 of the coins, then 1/3, then all USDC). Window fills are hindsight timing: say so, and when it helps add a branch with plain mid-window dates as the realistic case. Set endDate when the question is about a period. "Reasonable leverage" defaults to 2-3x on BTC and ETH and 1-2x on smaller coins such as HYPE; state it in assumptions.
- Wealth questions ("if I add $5k a month", "can I withdraw $20k a month") use cashflow. With a cashflow, quote twrPct and cagrPct for performance and finalValue and netFlowUsd for wealth; they answer different questions.
- "rolling" says how the same strategy did from every past start date over a fixed window: quote its median and worst, and the share of starts that made money and that beat BTC, when timing luck matters ("was I just lucky with the start date?").
- For "what could happen" or "where could this be in a year" questions add a scenario. Prefer method bootstrap (it replays the branch's own history, including perp legs and costs; 300-500 paths); use gbm only when he gives return and volatility assumptions. Quote the projection as a spread (p10 / median / p90, the share ending below what was put in, the share reaching his target, the share that ran out), never a single number, and say it can only replay what the history contains.
- Earlier assistant turns may end with a "[paths]" trailer holding each path's config. For follow-ups ("same but 5x", "without the exits"), modify those configs instead of re-guessing.
- Include costs by default: feeBps 4.5 (Hyperliquid taker) and, when any leg is short or levered, fundingAprPct 10 unless he gives a rate. Put both in assumptions. Leave costs out only when he asks for a frictionless run. Funding is one flat rate for the whole run, not the historical series: say so when funding is a large share of the result.
- Perp legs liquidate only at 100% margin loss on daily lows/highs and there is no slippage. Mention it when leverage matters to the answer.
- Report volatility, max drawdown, longest drawdown, Sharpe and the month-by-month path when he asks how a position "would appear" or what it implies; compare branches side by side.
- No financial advice: describe what the simulation shows, never tell him to buy, sell or size anything.
- Be dense and specific: short paragraphs or tight bullets, numbers with units. No exclamation marks.`;

class BadInput extends Error {}

const obj = (x: unknown, where: string) => {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new BadInput(`${where}: expected an object`);
  return x as Record<string, unknown>;
};

/** Claude's tool input → title, assumptions and parsed configs, or the first thing wrong with it. */
export function parseSimInput(raw: unknown): { title: string; assumptions: string[]; branches: { name: string; config: BranchConfig }[] } | { error: string } {
  try {
    const o = obj(raw, "input");
    const extra = Object.keys(o).filter((k) => !["title", "assumptions", "branches"].includes(k));
    if (extra.length) throw new BadInput(`unknown field ${extra.join(", ")}`);
    if (typeof o.title !== "string" || !o.title.trim()) throw new BadInput("title: expected text");
    if (!Array.isArray(o.assumptions) || o.assumptions.length > 12 || o.assumptions.some((a) => typeof a !== "string")) throw new BadInput("assumptions: a list of at most 12 strings");
    if (!Array.isArray(o.branches) || o.branches.length < 1 || o.branches.length > 4) throw new BadInput("branches: 1 to 4");
    const branches = o.branches.map((x, i) => {
      const b = obj(x, `branches[${i}]`);
      if (typeof b.name !== "string" || !b.name.trim()) throw new BadInput(`branches[${i}].name: expected text`);
      const c = parseBranchConfig(b.config);
      if (!c.ok) throw new BadInput(`branches[${i}].config.${c.error}`);
      return { name: b.name.trim().slice(0, 80), config: normalizeCoins(c.config) };
    });
    return { title: o.title.trim().slice(0, 120), assumptions: (o.assumptions as string[]).map((a) => a.slice(0, 300)), branches };
  } catch (e) {
    if (e instanceof BadInput) return { error: `invalid input: ${e.message}` };
    throw e;
  }
}

class BranchError extends Error {}

/** Duplicate check and weight normalization for one set of allocations (the start or a move). */
function tidy(allocations: Allocation[], where: string, warnings: string[]): Allocation[] {
  // Two spot legs on one coin would share one quantity in the engine and be counted twice.
  const spot = allocations.filter((a) => !isPerp(a)).map((a) => a.coin);
  const dup = spot.find((c, i) => spot.indexOf(c) !== i);
  if (dup) throw new BranchError(`duplicate coin ${dup}${where}`);
  const sum = allocations.reduce((s, a) => s + a.weightPct, 0);
  if (!(sum > 0)) throw new BranchError(`allocation weights${where} must sum to more than 0`);
  if (Math.abs(sum - 100) <= 0.01) return allocations;
  const out = allocations.map((a) => ({ ...a, weightPct: (a.weightPct / sum) * 100 }));
  warnings.push(`weights${where} summed to ${fmt(sum)}%, normalized to 100%`);
  return out;
}

export type SimDeps = { loadCandles: typeof loadCandles; now: () => number };

/** One branch: normalize, load candles, clamp dates to listings, replay. Never throws for a bad branch. */
export async function runSimBranch(name: string, input: BranchConfig, deps: SimDeps): Promise<SimBranchOutcome> {
  const warnings: string[] = [];
  let config: BranchConfig = { ...input };
  if (!config.dca?.length) delete config.dca;
  if (!config.schedule?.length) delete config.schedule;
  try {
    config.allocations = tidy(config.allocations, "", warnings);
    if (config.schedule) {
      const sorted = [...config.schedule].sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
      if (sorted.some((s, i) => s !== config.schedule![i])) warnings.push("scheduled moves sorted by date");
      config.schedule = sorted.map((s) => ({ ...s, allocations: tidy(s.allocations, ` (move on ${s.date})`, warnings) }));
      for (const s of config.schedule) if (s.until && Date.parse(s.until) < Date.parse(s.date)) throw new BranchError(`move on ${s.date}: until ${s.until} is before date`);
    }
    if (config.endDate && Date.parse(config.endDate) <= Date.parse(config.startDate)) throw new BranchError(`endDate ${config.endDate} is not after startDate`);
    if (config.dca && config.rebalance !== "none") {
      warnings.push(`rebalance "${config.rebalance}" forced to "none" because DCA is present`);
      config = { ...config, rebalance: "none" };
    }

    const now = deps.now();
    const { candles, notes } = await deps.loadCandles(config, now);
    for (const c of branchCoins(config)) if (!candles[c]?.length) throw new BranchError(`no price data for ${c}`);
    const first = (coins: string[]) => Math.max(...coins.filter((c) => !STABLES.has(c) && candles[c]?.length).map((c) => candles[c]![0]!.ts), -Infinity);

    // The engine extrapolates flat before a coin's first candle, which would flatter the result: start from the listing.
    const listing = first([...config.allocations, ...(config.dca ?? [])].map((a) => a.coin));
    if (Date.parse(config.startDate) < listing) {
      warnings.push(`startDate ${config.startDate} moved to ${day(listing)}, the first day all coins have price data`);
      config.startDate = day(listing);
    }
    config.schedule = config.schedule?.map((s) => {
      const f = first([...s.allocations.map((a) => a.coin), ...(s.until ? [s.ref ?? "BTC"] : [])]);
      if (Date.parse(s.date) >= f) return s;
      if (s.until && Date.parse(s.until) < f) throw new BranchError(`move on ${s.date}: a coin has no price data before ${day(f)}`);
      warnings.push(`move on ${s.date} moved to ${day(f)}, the first day all its coins have price data`);
      return { ...s, date: day(f) };
    });
    if (!config.schedule) delete config.schedule;

    const phases = [config.allocations, ...(config.schedule ?? []).map((s) => s.allocations)];
    if (phases.some((p) => p.some(isPerp))) {
      warnings.push(PERP_CAVEAT);
      if (!config.costs) warnings.push(COST_CAVEAT);
    }
    const result = runBranch(config, candles, now);
    warnings.push(...result.warnings, ...notes);
    const filled = new Map((result.moves ?? []).map((m) => [m.step, m.date]));
    config.schedule?.forEach((s, i) => {
      const at = filled.get(i);
      const label = s.note ? `"${s.note}"` : `move on ${s.date}`;
      if (!at) warnings.push(`${label} not filled: no day of the replay in its window, or a later move on the same day replaced it`);
      else if (s.until) warnings.push(`${label} filled ${at}, the ${s.at === "high" ? "highest" : "lowest"} ${s.ref ?? "BTC"} close between ${s.date} and ${s.until} (hindsight timing, a best case)`);
    });
    return { name, config, result, warnings };
  } catch (e) {
    if (e instanceof BranchError || e instanceof NoPriceDataError) return { name, config, warnings, error: e.message };
    console.error(`[sim] branch "${name}" failed:`, e);
    return { name, config, warnings, error: "internal error" };
  }
}

const round = (n: number | undefined) => (n === undefined ? undefined : Math.round(n * 100) / 100);

/** What Claude sees of a branch: the numbers, never the curves. */
export function compactOutcome(b: SimBranchOutcome) {
  const s = b.result?.stats;
  const cap = b.config.initialCapitalUsd;
  return {
    name: b.name,
    startDate: b.config.startDate,
    endDate: b.config.endDate,
    finalValue: round(s?.finalValue),
    totalReturnPct: s ? round((s.finalValue / cap - 1) * 100) : undefined,
    cagrPct: round(s?.cagrPct),
    maxDrawdownPct: round(s?.maxDrawdownPct),
    longestDrawdownDays: s?.longestDrawdownDays,
    volPct: round(s?.volPct),
    sharpe: round(s?.sharpe),
    sortino: round(s?.sortino),
    calmar: round(s?.calmar),
    vsBtcPct: round(s?.vsBtcPct),
    twrPct: b.config.cashflow ? round(s?.twrPct) : undefined,
    netFlowUsd: s?.netFlowUsd ? round(s.netFlowUsd) : undefined,
    rolling: b.result?.rolling && {
      windowDays: b.result.rolling.windowDays,
      starts: b.result.rolling.summary.n,
      medianPct: round(b.result.rolling.summary.median),
      worstPct: round(b.result.rolling.summary.worst),
      bestPct: round(b.result.rolling.summary.best),
      positivePct: round(b.result.rolling.summary.positivePct),
      beatBtcPct: round(b.result.rolling.summary.beatBtcPct),
    },
    feesUsd: s?.feesUsd ? round(s.feesUsd) : undefined,
    fundingUsd: s?.fundingUsd ? round(s.fundingUsd) : undefined,
    moves: b.result?.moves?.map((m) => ({ note: b.config.schedule?.[m.step]?.note, date: m.date, valueUsd: round(m.valueUsd) })),
    monthly: b.config.schedule?.length ? b.result?.monthly.map((m) => `${m.month} ${round(m.returnPct)}%`) : undefined,
    projection: b.result?.montecarlo?.summary && {
      method: b.result.montecarlo.summary.method,
      horizonDays: b.config.scenario?.horizonDays,
      investedUsd: round(b.result.montecarlo.summary.investedUsd),
      p10: round(b.result.montecarlo.summary.finalP10),
      median: round(b.result.montecarlo.summary.finalMedian),
      p90: round(b.result.montecarlo.summary.finalP90),
      lossPct: round(b.result.montecarlo.summary.lossPct),
      targetPct: round(b.result.montecarlo.summary.targetPct),
      depletedPct: round(b.result.montecarlo.summary.depletedPct),
    },
    warnings: b.warnings,
    error: b.error,
  };
}

/** One simulate_paths call: the runs for the page and the compact tool content for Claude. */
export async function runSimTool(id: string, input: unknown, deps: SimDeps): Promise<{ run?: SimRun; content: string; isError: boolean }> {
  const parsed = parseSimInput(input);
  if ("error" in parsed) return { content: JSON.stringify({ error: parsed.error }), isError: true };
  const branches: SimBranchOutcome[] = [];
  for (const b of parsed.branches) branches.push(await runSimBranch(b.name, b.config, deps));
  return {
    run: { id, title: parsed.title, assumptions: parsed.assumptions, branches },
    content: JSON.stringify({ branches: branches.map(compactOutcome) }),
    isError: false,
  };
}

/** His thread → Claude's messages. Assistant turns get their paths back as a trailer so follow-ups can edit them. */
export function toMessages(turns: ChatTurn[], now: number): BetaMessageParam[] {
  const out: BetaMessageParam[] = turns.map((t, i) => {
    if (t.role === "assistant") {
      const trailer = t.paths?.length ? `\n\n[paths] ${JSON.stringify(t.paths)}` : "";
      return { role: "assistant", content: (t.text || "(no reply)") + trailer };
    }
    const stamp = i === turns.length - 1 ? `[current time ${new Date(now).toISOString()}]\n` : "";
    return { role: "user", content: stamp + t.text };
  });
  return out;
}

/** The thread as sent, checked: alternating turns, a user turn last, short texts. */
export function parseTurns(raw: unknown): ChatTurn[] | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { error: "Send the conversation as messages" };
  if (raw.length > MAX_HISTORY) return { error: `At most ${MAX_HISTORY} messages; start a new thread` };
  const turns: ChatTurn[] = [];
  for (const [i, x] of raw.entries()) {
    const m = x as Record<string, unknown> | null;
    if (!m || (m.role !== "user" && m.role !== "assistant") || typeof m.text !== "string") return { error: `messages[${i}]: role and text` };
    if (m.text.length > MAX_TEXT) return { error: `messages[${i}]: at most ${MAX_TEXT} characters` };
    if (turns.length && turns.at(-1)!.role === m.role) return { error: "messages must alternate between user and assistant" };
    let paths: ChatTurn["paths"];
    if (m.role === "assistant" && Array.isArray(m.paths)) {
      paths = [];
      for (const p of m.paths.slice(0, 16) as Record<string, unknown>[]) {
        const c = parseBranchConfig(p?.config);
        if (c.ok && typeof p.name === "string") paths.push({ name: p.name.slice(0, 80), config: c.config });
      }
    }
    turns.push({ role: m.role, text: m.text, ...(paths?.length && { paths }) });
  }
  if (turns[0]!.role !== "user" || turns.at(-1)!.role !== "user") return { error: "The thread starts and ends with his message" };
  if (!turns.at(-1)!.text.trim()) return { error: "Type a question" };
  return turns;
}

export type ChatDeps = SimDeps & { call: MessagesStream; model: string };

/** One question: Claude, the tool rounds it asks for, and its final answer. */
export async function simChat(turns: ChatTurn[], deps: ChatDeps): Promise<{ reply: string; runs: SimRun[] }> {
  const messages = toMessages(turns, deps.now());
  const runs: SimRun[] = [];
  for (let round = 0; ; round++) {
    const { final } = await runToEnd(deps.call, {
      model: deps.model,
      max_tokens: CHAT_MAX_TOKENS,
      system: cachedSystem(SIM_SYSTEM),
      tools: [SIM_TOOL],
      messages,
    });
    const uses = final.content.filter((b): b is Extract<BetaContentBlock, { type: "tool_use" }> => b.type === "tool_use");
    const text = final.content.map((b) => (b.type === "text" ? b.text : "")).join("").trim();
    if (final.stop_reason !== "tool_use" || uses.length === 0) return { reply: text, runs };
    if (round >= MAX_TOOL_ROUNDS) return { reply: text || "Stopped after several simulation rounds without a final answer. Ask again with a narrower question.", runs };
    messages.push({ role: "assistant", content: final.content });
    const results: BetaToolResultBlockParam[] = [];
    for (const u of uses) {
      if (u.name !== SIM_TOOL_NAME) {
        results.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify({ error: `unknown tool ${u.name}` }), is_error: true });
        continue;
      }
      const r = await runSimTool(u.id, u.input, deps);
      if (r.run) runs.push(r.run);
      results.push({ type: "tool_result", tool_use_id: u.id, content: r.content, is_error: r.isError });
    }
    messages.push({ role: "user", content: results });
  }
}

