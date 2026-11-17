// The research desk's shapes (docs/research-spec.md, "Shapes"). The frontend codes against these.
export type { Thesis } from "../journal/thesis.ts";

export type Source = { title: string; url: string };
export type CoinNote = {
  coin: string;
  /** 2–4 sentences. */
  read: string;
  thesis_fit: "agrees" | "disagrees" | "mixed" | "no_thesis";
  catalysts: string[];
  risks: string[];
  /** Indexes into DeskNote.sources. */
  sources: number[];
};
export type DeskNote = {
  id: string;
  created: string;
  model: string;
  summary: string;
  coins: CoinNote[];
  watch: string[];
  sources: Source[];
  usage: { input_tokens: number; output_tokens: number; web_searches: number };
};

export type Bucket = { key: string; trades: number; total_r: number };
export type ReviewNumbers = {
  week_start: string;
  trades: number;
  wins: number;
  win_rate: number | null;
  total_r: number | null;
  avg_r: number | null;
  by_coin: Bucket[];
  by_weekday: Bucket[];
  /** Closed trades grouped by their plan's research stance; "none" when the trade had no researched plan. */
  by_research: { key: ResearchStance | "none"; trades: number; total_r: number }[];
  against_regime: { trades: number; total_r: number };
  against_thesis: { trades: number; total_r: number };
  plans: { saved: number; placed: number; refused: number };
  stop_outs: number;
  overrides: number;
};
export type Finding = { title: string; detail: string; evidence: string[] };
export type WeeklyReview = {
  id: string;
  created: string;
  model: string;
  numbers: ReviewNumbers;
  findings: Finding[];
  keep_doing: string[];
  change: string[];
  usage: { input_tokens: number; output_tokens: number };
};

export type ResearchKind = "note" | "review";

/** Plan research (docs/research-spec.md, "Change: no on-demand note, research per plan"): one per plan. */
export type ResearchStance = "supports" | "challenges" | "mixed";
export type PlanResearch = {
  created: string;
  model: string;
  /** 2–3 sentences on the setup as it stands. */
  summary: string;
  /** What changed since his thesis was written, or "No thesis for this coin.". */
  since_thesis: string;
  /** Up to 4 concrete things that would prove the plan wrong, beyond the stop. */
  against: string[];
  /** Whether funding and open interest lean with or against this side. */
  positioning: string;
  stance: ResearchStance;
  /** Only URLs that came back from the web search. */
  sources: Source[];
  usage: { input_tokens: number; output_tokens: number; web_searches: number };
};
export type PlanResearchStatus = "none" | "running" | "done" | "failed";
