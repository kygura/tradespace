// The five-year plan as data (docs/five-year-plan.md is the long write-up): what the plan is for, its phases keyed to
// the macro gate, the dated milestones, the dry-powder model and the decisions still his. The page, the API and the
// CLI read this; the gate itself is scored live (src/macro.ts) and logged weekly (gate-log.ts).
import { GATE_PHASES, MACRO, type GatePhase } from "../macro.ts";
import { RAMPS, TIMING, run } from "../plan/dry-powder.ts";

export const PLAN_WRITTEN = "2026-12-01";

export const GOAL =
  "Use prop accounts (Kraken Prop / Breakout, Propr) to build, by the next bull season, wealth comparable to what $2.5M and the 2025 trades would have given; stack the payouts as liquid dry powder and deploy it when the macro gate opens.";

export const GATE_NOTE =
  "The gate times the build-up and the dry-powder deployment. It never decides whether the prop accounts trade now: a shut gate doesn't stop trading what's in front of us. Read it as context for bias and size.";

export interface PhaseSpec {
  phase: GatePhase;
  name: string;
  /** When the gate says this phase, in words, from MACRO.gate. */
  rule: string;
  summary: string;
  prop: string;
  dryPowder: string;
}

export function phases(): PhaseSpec[] {
  const G = MACRO.gate;
  return [
    {
      phase: 1,
      name: "Bottom and accumulation",
      rule: `0-${G.rampAt - 1} of 7 open`,
      summary: GATE_PHASES[1],
      prop: "Trade the tape in front of you, longs and shorts weighed the same, flat sizing. Fill the accounts toward the $500K caps.",
      dryPowder: "Every payout withdrawn to stables; nothing deployed.",
    },
    {
      phase: 2,
      name: "Ramp",
      rule: `${G.rampAt}-${G.deployAt - 1} of 7 open`,
      summary: GATE_PHASES[2],
      prop: "Long holds on the funded accounts carry the first leg; no shorts against them.",
      dryPowder: "Still in stables; sleeve plans and wallets set up.",
    },
    {
      phase: 3,
      name: "Deploy",
      rule: `${G.deployAt}+ of 7 open for ${G.deployWeeks} straight weekly reads, with both confirmations`,
      summary: GATE_PHASES[3],
      prop: "Holds pay out at checkpoints; keep trading each account through the season.",
      dryPowder: "Deploy into the sleeves in tranches.",
    },
    {
      phase: 4,
      name: "Late season and exit",
      rule: `Phase 3 held within the last ${G.weeks} weeks and fewer than ${G.deployAt} open now`,
      summary: GATE_PHASES[4],
      prop: "Top shorts only without opposite exposure.",
      dryPowder: "Profit swept to stables weekly; sleeves cut as the gate closes.",
    },
  ];
}

export interface Milestone {
  when: string;
  gate: string;
  prop: string;
  dryPowder: string;
  check: string;
}

/** Base-case expectations; each phase starts when the gate says, not on these dates. */
export const MILESTONES: Milestone[] = [
  {
    when: "Dec 2026 - Mar 2027",
    gate: "Phase 1",
    prop: "Pass Propr 25K Turbo. Buy Propr 2-Step 100K, then 200K. Fill Breakout/Kraken toward $200K. $300K funded by end Q1 2027.",
    dryPowder: "Evaluation costs paid back",
    check: "Bottom scenario A, B or C resolved",
  },
  {
    when: "Mid 2027",
    gate: "Phase 1; phase 2 if the early scenario runs",
    prop: "$500K funded",
    dryPowder: "~$20K",
    check: "First payout checkpoint. Hikes priced out, real yields off their peak",
  },
  {
    when: "End 2027",
    gate: "Phase 2 if 3-4 of 7 open",
    prop: "Holds paid out at checkpoints",
    dryPowder: "~$70K",
    check: "Weekly close over 68K with ETF inflows",
  },
  {
    when: "2028",
    gate: "Phase 3 once 5+ of 7 hold 4 weeks with both confirmations",
    prop: "$500K funded, ~$25K a quarter in payouts",
    dryPowder: "~$120K by Q2, ~$170K by Q4",
    check: "Cuts, halving in April, election in November",
  },
  {
    when: "2029",
    gate: "Phase 3, or phase 4 as conditions close",
    prop: "Keep running, pay out often",
    dryPowder: "~$220K by Q2 if still waiting",
    check: "Exits as the gate closes; shorts at the top with the same rigor",
  },
];

export const DECIDED = [
  "Flat sizing on the prop accounts, no adding to winners (1 Dec 2026)",
  "The gate is built into Tradespace and read weekly (1 Dec 2026)",
  "A shut gate never stops trading the tape (1 Dec 2026)",
];

export const OPEN_DECISIONS = [
  "Gate thresholds and phase rules (MACRO.gate in src/macro.ts)",
  "Timing weights (early 2027 / 2028 / 2029+) and the bankroll target",
  "Evaluation mix to fill the $500K",
  "Keep profit on Kraken or withdraw it",
  "Where the cash waits",
  "Bankroll split across the sleeves and per-bet size",
  "How much of the $300K Propr allowance to use",
  "Bottom scenario weights (A / B / C)",
];

export interface DryPowderRow {
  ramp: string;
  returnPa: number;
  /** Cash at each timing scenario's midpoint, in TIMING order. */
  atStart: number[];
  weighted: number;
}

/** The dry-powder model (src/plan/dry-powder.ts): cash in his wallets when the bull starts, all payouts withdrawn. */
export function dryPowder(): { timing: { name: string; quarter: string; odds: number }[]; rows: DryPowderRow[]; planLine: { ramp: string; returnPa: number } } {
  const rows: DryPowderRow[] = [];
  for (const ramp of RAMPS)
    for (const r of [0.15, 0.25]) {
      const q = run(ramp, r, 0);
      const atStart = TIMING.map((t) => q.find((x) => x.q === t.q)?.cash ?? 0);
      rows.push({ ramp: ramp.name, returnPa: r, atStart, weighted: Math.round(TIMING.reduce((s, t, i) => s + t.p * atStart[i]!, 0)) });
    }
  return { timing: TIMING.map((t) => ({ name: t.name, quarter: t.q, odds: t.p })), rows, planLine: { ramp: "full", returnPa: 0.25 } };
}

export interface PlanSpec {
  written: string;
  goal: string;
  gateNote: string;
  phases: PhaseSpec[];
  milestones: Milestone[];
  dryPowder: ReturnType<typeof dryPowder>;
  decided: string[];
  openDecisions: string[];
  doc: string;
}

export function planSpec(): PlanSpec {
  return {
    written: PLAN_WRITTEN,
    goal: GOAL,
    gateNote: GATE_NOTE,
    phases: phases(),
    milestones: MILESTONES,
    dryPowder: dryPowder(),
    decided: DECIDED,
    openDecisions: OPEN_DECISIONS,
    doc: "docs/five-year-plan.md",
  };
}
