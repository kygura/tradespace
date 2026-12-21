// The first goal in the system: the five-year plan (docs/five-year-plan.md), as nodes on the three horizons. Written
// once, by the system, when the goals list is first read and no goal was ever seeded (goal:seeded); after that it is
// his goal like any other: he and Claude revise it, and dropping it never brings it back.
import type { Kv } from "../journal/store.ts";
import { MACRO } from "../macro.ts";
import { RAMPS, TIMING, run } from "../plan/dry-powder.ts";
import { goalService } from "./service.ts";

export const SEED_KEY = "goal:seeded";
export const FIVE_YEAR_ID = "five-year";
const TEN_YEARS_MS = 10 * 365 * 86_400_000;

function dryPowderLine(): string {
  const ramp = RAMPS.find((r) => r.name === "full") ?? RAMPS[0]!;
  const q = run(ramp, 0.25, 0);
  const cash = TIMING.map((t) => q.find((x) => x.q === t.q)?.cash ?? 0);
  const k = (n: number) => `$${Math.round(n / 1000)}K`;
  const weighted = TIMING.reduce((s, t, i) => s + t.p * cash[i]!, 0);
  return `Plan line (full ramp, 25% a year on the prop accounts, flat sizing, every payout withdrawn): ${TIMING.map((t, i) => `${t.name} ${k(cash[i]!)}`).join(", ")}; ${k(weighted)} weighted by the timing odds (${TIMING.map((t) => `${Math.round(t.p * 100)}%`).join(" / ")}).`;
}

/** The revision that loads the plan, as sent to goals.revise (raw: it goes through the same parser as any other). */
export function fiveYearRevision(): { reason: string; ops: Record<string, unknown>[] } {
  const G = MACRO.gate;
  const raw = {
    reason: "Loaded from the five-year plan of 1 Dec 2026 (docs/five-year-plan.md)",
    ops: [
      // Long horizon: the end state and what times it.
      {
        op: "add_node",
        ref: "end",
        kind: "objective",
        horizon: "long",
        title: "Wealth the 2025 trades on $2.5M would have given",
        body: "The 2025 backtest (PR 66) put it near $15M. Built from prop payouts stacked as dry powder, deployed when the bull season starts, 2027-2029.",
        cadence: "quarterly",
        due: "2029-12-31",
      },
      {
        op: "add_node",
        ref: "deploy",
        parent: "end",
        kind: "milestone",
        horizon: "long",
        title: "Deploy the dry powder when the macro gate opens",
        body: `Phase 3: ${G.deployAt}+ of 7 gate conditions open for ${G.deployWeeks} straight weekly reads with both confirmations (ETF flows, stablecoin supply). Deploy into the sleeves in tranches. The gate times this, never whether the prop accounts trade now. ${dryPowderLine()}`,
        cadence: "weekly",
        checks: [
          { text: `Gate at the deploy line (${G.deployAt}+ of 7 open)`, check: { kind: "gate_open", op: ">=", count: G.deployAt } },
          { text: "Gate in phase 3 (deploy)", check: { kind: "gate_phase", phase: 3 } },
        ],
        options: ["Kraken USD/USDG on the exchange while it waits", "USDC in my own wallet while it waits"],
      },
      {
        op: "add_node",
        parent: "end",
        kind: "milestone",
        horizon: "long",
        title: "Late season: exit as the gate closes, top shorts",
        body: "Phase 4: profit swept to stables weekly, sleeves cut as conditions close; shorts at the top with the same rigor, without opposite exposure.",
        cadence: "weekly",
        checks: [{ text: "Gate in phase 4 (late season)", check: { kind: "gate_phase", phase: 4 } }],
      },
      {
        op: "add_node",
        parent: "end",
        kind: "thesis",
        horizon: "long",
        title: "When the next bull run starts",
        body: "Early Q2-Q4 2027 (30%): peak Fed hawkishness passes in H1 2027 and the 54-68K band holds. Base 2028 (45%): cuts, the April halving, the November election. Late 2029+ (25%): a credit event or recession takes crypto down first. Weights are mine; set yours.",
        cadence: "monthly",
        options: ["Keep 30 / 45 / 25", "More weight on early 2027 (my breakout timing)"],
      },
      // Mid horizon: funding the accounts, the ramp.
      {
        op: "add_node",
        ref: "fund",
        parent: "end",
        kind: "milestone",
        horizon: "mid",
        title: "$300K funded by end Q1 2027",
        body: "Pass the active evaluations (GET /api/public/accounts). Buy Propr 2-Step 100K, then 200K. Fill Breakout/Kraken toward $200K. Evaluation costs paid back.",
        cadence: "monthly",
        due: "2027-03-31",
        options: [
          "Cheapest: Kraken/Breakout Turbo 200K ($660, 3% static floor) plus Propr 2-Step 200K and 100K ($2,248)",
          "Most hold room: Kraken Classic 100K x2 ($1,600, 6% floor) plus the same Propr pair",
        ],
      },
      {
        op: "add_node",
        parent: "fund",
        kind: "milestone",
        horizon: "mid",
        title: "$500K funded, first payout checkpoint",
        body: "About $20K of dry powder by mid 2027. Hikes priced out, real yields off their peak.",
        cadence: "monthly",
        due: "2027-06-30",
        options: ["Keep profit on Kraken", "Withdraw profit from Kraken"],
      },
      {
        op: "add_node",
        parent: "end",
        kind: "milestone",
        horizon: "mid",
        title: "Ramp: long holds on the funded accounts",
        body: `Phase 2: ${G.rampAt} to ${G.deployAt - 1} of 7 open. Long holds carry the first leg; no shorts against them. Dry powder stays in stables; sleeve plans and wallets set up.`,
        cadence: "weekly",
        checks: [{ text: `Gate at the ramp line (${G.rampAt}+ of 7 open)`, check: { kind: "gate_open", op: ">=", count: G.rampAt } }],
      },
      // Short horizon: the bottom, the theses and proposals that act on it now.
      {
        op: "add_node",
        ref: "bottom",
        parent: "fund",
        kind: "thesis",
        horizon: "short",
        title: "BTC bottom by end Q1 2027: band, one more leg, or capitulation",
        body: "A. The band holds (35%): base between 54K and 68K, weekly close over the 200-week average (~68K) with ETF inflows. B. One leg to the realized price (45%): weekly close under 54K, 48-53K, a base under the realized price. C. Deep capitulation (20%): 37-45K. Rallies into 61.7-66K stay short setups until a daily close over 66K; 68K is the weekly line above which shorting the range stops.",
        cadence: "daily",
        thesis_ref: "asset:BTC",
        checks: [
          { text: "BTC under 54K (B in play)", check: { kind: "price_vs_level", asset: "BTC", op: "<", level: 54000 } },
          { text: "BTC over 66K (the short zone is broken)", check: { kind: "price_vs_level", asset: "BTC", op: ">", level: 66000 } },
          { text: "BTC under 45K (C in play)", check: { kind: "price_vs_level", asset: "BTC", op: "<", level: 45000 } },
        ],
        options: ["Weights 35 / 45 / 20", "Weights 25 / 55 / 20 (the Nov 26 read)"],
      },
      {
        op: "add_node",
        parent: "bottom",
        kind: "proposal",
        horizon: "short",
        title: "BTC short from the 61.7-66K rally zone",
        body: "Rallies into 61.7-66K are short setups while BTC has no daily close over 66K. The planned short of Nov 25: 62,800, stop 63,550, target 60,550.",
        proposal: { asset: "BTC", side: "short", timeframe: "4h", entry: "62,800 inside the 61.7-66K zone", stop: 63550, targets: [60550], size: "" },
        checks: [
          { text: "BTC in the short zone (at or over 61.7K)", check: { kind: "price_vs_level", asset: "BTC", op: ">=", level: 61700 } },
          { text: "BTC over 66K: the setup is off", check: { kind: "price_vs_level", asset: "BTC", op: ">", level: 66000 } },
        ],
      },
      {
        op: "add_node",
        parent: "bottom",
        kind: "proposal",
        horizon: "short",
        title: "BTC long ladder at the realized price",
        body: "Scenario B's accumulation window. The ladder in account-plan.md: 53.3K / 51.3K / 48.0K, stop 44.6K. A weekly close under 54K is a short trigger into 53K first, then this long.",
        proposal: { asset: "BTC", side: "long", timeframe: "1d", entry: "ladder 53,300 / 51,300 / 48,000", stop: 44600, targets: [], size: "" },
        checks: [
          { text: "BTC at the top rung (53.3K or under)", check: { kind: "price_vs_level", asset: "BTC", op: "<=", level: 53300 } },
          { text: "BTC at the stop (44.6K or under)", check: { kind: "price_vs_level", asset: "BTC", op: "<=", level: 44600 } },
        ],
      },
      {
        op: "add_node",
        parent: "fund",
        kind: "action",
        horizon: "short",
        title: "Pass the active evaluations",
        body: "The accounts are the live list (GET /api/public/accounts: Propr from its API, hand-listed ones still active). Then buy Propr 2-Step 100K.",
        cadence: "weekly",
      },
      {
        op: "add_node",
        parent: "end",
        kind: "action",
        horizon: "short",
        title: "Set the gate thresholds and phase rules",
        body: `Proposed: ${G.rampAt} of 7 for the ramp, ${G.deployAt} of 7 for ${G.deployWeeks} weeks plus both confirmations to deploy (MACRO.gate in src/macro.ts).`,
        cadence: "monthly",
        options: ["Keep the proposed thresholds", "Change them"],
      },
    ],
  };
  return raw;
}

/** Seeds the five-year goal once. True when it wrote it. */
export async function seedGoals(kv: Kv, now: () => number = Date.now): Promise<boolean> {
  if (!(await kv.setNx(SEED_KEY, new Date(now()).toISOString(), TEN_YEARS_MS))) return false;
  const goals = goalService(kv, now);
  if ((await goals.store.read(FIVE_YEAR_ID)) !== null) return false;
  await goals.create(
    {
      title: "Five-year prop trading plan",
      statement:
        "Use prop accounts (Kraken Prop / Breakout, Propr) to build, by the next bull season, wealth comparable to what $2.5M and the 2025 trades would have given: stack the payouts as liquid dry powder from the bear-market bottom, and deploy it when the macro gate opens. A shut gate never stops trading what is in front of us.",
    },
    "system",
    FIVE_YEAR_ID,
  );
  await goals.revise(FIVE_YEAR_ID, fiveYearRevision(), "system");
  return true;
}
