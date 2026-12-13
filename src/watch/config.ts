// What the watch measures against and how loud it is, from files on the control branch, so the interpretation layer
// or Nicolás can change them without a deploy. The code holds starting values only.
//
//   radar/config.json    thresholds (triggers, sweep) and the wake (severity, quiet hours, gap). Any key left out keeps
//                        its default; a value out of range is dropped and named.
//   radar/profiles.json  account profiles: platform, size, drawdown rules, leverage options, risk per trade, minimum
//                        R:R. The watch never sizes or trades; it carries them to the reader with the regime.
//
// Both are parsed here and never throw on content: a bad file keeps the defaults (config) or nothing (profiles), and
// the reason goes into the feed.
import { DEFAULT_FORCED, FORCED_RANGE, FORCED_TF_RANGE, type ForcedConfig } from "./forced.ts";
import { DEFAULT_NARRATIVE, type NarrativeConfig } from "./narratives.ts";
import { parseTimeframe } from "../timeframe.ts";
import { DEFAULT_SWEEP, type SweepConfig } from "./sweep.ts";
import { DEFAULT_TRIGGERS, type Triggers } from "./triggers.ts";
import { parseWindowWake, type WindowWake } from "./windows.ts";
import type { RadarEvent, Severity } from "./types.ts";

const M = 60_000;

/** `windows`: which volatility windows queue a wake item (src/watch/windows.ts); keys left out keep the defaults. */
/** `attentionCap`: how many coin rows a wake lists before the rest are only counted (src/watch/queue.ts foldByCoin). */
export type WakeOverride = { minSeverity?: Severity; quiet?: string | null; minGapMin?: number; attentionCap?: number; windows?: Partial<WindowWake> };
/** `forced`: the trapped-side map's windows (timeframes) and bounds (src/watch/forced.ts). */
/** `timing`: the setup timing layer (src/desk/timing.ts). triggeredTtl: how long a triggered setup stays triggered
 * before code reads its conditions again from scratch (a timeframe, "15m" to "1w"). */
export type TimingConfig = { triggeredTtl: string };
export const DEFAULT_TIMING: TimingConfig = { triggeredTtl: "4h" };
export const TIMING_TF_RANGE: Record<keyof TimingConfig, [number, number]> = { triggeredTtl: [15, 10_080] };

export type RadarConfig = { updatedAt?: string; triggers: Triggers; sweep: SweepConfig; wake: WakeOverride; narratives: NarrativeConfig; forced: ForcedConfig; timing: TimingConfig };

export const defaultConfig = (): RadarConfig => ({ triggers: structuredClone(DEFAULT_TRIGGERS), sweep: structuredClone(DEFAULT_SWEEP), wake: {}, narratives: { ...DEFAULT_NARRATIVE }, forced: { ...DEFAULT_FORCED }, timing: { ...DEFAULT_TIMING } });

/** The triggered-setup TTL in minutes, from the config (falls back to the default on anything unreadable). */
export const triggeredTtlMin = (c: Pick<RadarConfig, "timing"> | null | undefined): number => parseTimeframe(c?.timing?.triggeredTtl ?? "") ?? parseTimeframe(DEFAULT_TIMING.triggeredTtl)!;

/** Allowed range for each numeric key. Wide enough for any regime, narrow enough that a typo can't silence the watch. */
const TRIGGER_RANGE: Record<Exclude<keyof Triggers, "cooldownMs" | "edgeAtr">, [number, number]> = {
  edgePct: [0.05, 20],
  edgeRearmPct: [0.1, 40],
  oiDropPct: [0.5, 50],
  oiDropHighPct: [1, 80],
  fundingApr: [1, 2000],
  fundingHighApr: [1, 5000],
  fundingSpreadApr: [1, 2000],
  moveZ: [0.5, 10],
  moveHighZ: [0.5, 20],
  moveResidZ: [0, 10],
  moveResidHighZ: [0, 20],
  crowdFundingZ: [0, 100],
  crowdFundingPctile: [0.5, 1],
  crowdMinApr: [0, 5000],
  crowdOiPctile: [0, 1],
  crowdMaxFollowZ: [-10, 10],
  liqUsd: [1_000, 1e10],
  liqOneSided: [0.5, 1],
};
const SWEEP_RANGE: Record<"resetPct" | "flatFundingApr" | "expireHours" | "peakLookbackHours", [number, number]> = {
  resetPct: [0.5, 50],
  flatFundingApr: [0, 500],
  expireHours: [1, 96],
  peakLookbackHours: [0.5, 48],
};

const NARRATIVE_RANGE: Record<keyof NarrativeConfig, [number, number]> = {
  nearDays: [0, 90],
  crowdLongApr: [0, 2000],
  crowdShortApr: [-2000, 50],
  crowdLsHigh: [1, 20],
  crowdLsLow: [0.05, 1],
};

const inRange = (x: unknown, [lo, hi]: [number, number]): x is number => typeof x === "number" && Number.isFinite(x) && x >= lo && x <= hi;
const obj = (x: unknown): Record<string, unknown> => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {});

/** Parse radar/config.json over the defaults. Throws only on text that is not JSON. */
export function parseConfig(text: string): { config: RadarConfig; dropped: string[] } {
  const raw = obj(JSON.parse(text));
  const cfg = defaultConfig();
  const dropped: string[] = [];
  const t = obj(raw.triggers);
  for (const [k, v] of Object.entries(t)) {
    if (k === "cooldownMin") continue;
    if (k === "edgeAtr") {
      if (v === null) cfg.triggers.edgeAtr = null;
      else if (inRange(v, [0.1, 20])) cfg.triggers.edgeAtr = v;
      else dropped.push("triggers.edgeAtr");
      continue;
    }
    const range = TRIGGER_RANGE[k as keyof typeof TRIGGER_RANGE];
    if (range && inRange(v, range)) (cfg.triggers as Record<string, unknown>)[k] = v;
    else dropped.push(`triggers.${k}`);
  }
  for (const [k, v] of Object.entries(obj(t.cooldownMin))) {
    if (k in cfg.triggers.cooldownMs && inRange(v, [0, 7 * 24 * 60])) cfg.triggers.cooldownMs[k as RadarEvent["kind"]] = v * M;
    else dropped.push(`triggers.cooldownMin.${k}`);
  }
  for (const [k, v] of Object.entries(obj(raw.sweep))) {
    const range = SWEEP_RANGE[k as keyof typeof SWEEP_RANGE];
    if (!range || !inRange(v, range)) {
      dropped.push(`sweep.${k}`);
      continue;
    }
    if (k === "expireHours") cfg.sweep.expireMs = v * 60 * M;
    else if (k === "peakLookbackHours") cfg.sweep.peakLookbackMs = v * 60 * M;
    else (cfg.sweep as Record<string, number>)[k] = v;
  }
  for (const [k, v] of Object.entries(obj(raw.narratives))) {
    const range = NARRATIVE_RANGE[k as keyof NarrativeConfig];
    if (range && inRange(v, range)) cfg.narratives[k as keyof NarrativeConfig] = v;
    else dropped.push(`narratives.${k}`);
  }
  for (const [k, v] of Object.entries(obj(raw.forced))) {
    const tf = FORCED_TF_RANGE[k as keyof typeof FORCED_TF_RANGE];
    if (tf) {
      const min = typeof v === "string" ? parseTimeframe(v) : null;
      if (min != null && min >= tf[0] && min <= tf[1] && (k !== "volumeTf" || [15, 60, 240].includes(min))) (cfg.forced as Record<string, unknown>)[k] = (v as string).trim();
      else dropped.push(`forced.${k}`);
      continue;
    }
    const range = FORCED_RANGE[k as keyof typeof FORCED_RANGE];
    if (range && inRange(v, range)) (cfg.forced as Record<string, unknown>)[k] = v;
    else dropped.push(`forced.${k}`);
  }
  for (const [k, v] of Object.entries(obj(raw.timing))) {
    const tf = TIMING_TF_RANGE[k as keyof TimingConfig];
    const min = tf && typeof v === "string" ? parseTimeframe(v) : null;
    if (tf && min != null && min >= tf[0] && min <= tf[1]) cfg.timing[k as keyof TimingConfig] = (v as string).trim();
    else dropped.push(`timing.${k}`);
  }
  const w = obj(raw.wake);
  if ("minSeverity" in w) {
    if (w.minSeverity === "low" || w.minSeverity === "medium" || w.minSeverity === "high") cfg.wake.minSeverity = w.minSeverity;
    else dropped.push("wake.minSeverity");
  }
  if ("quiet" in w) {
    if (w.quiet === null || (typeof w.quiet === "string" && /^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(w.quiet))) cfg.wake.quiet = w.quiet as string | null;
    else dropped.push("wake.quiet");
  }
  if ("minGapMin" in w) {
    if (inRange(w.minGapMin, [0, 24 * 60])) cfg.wake.minGapMin = w.minGapMin;
    else dropped.push("wake.minGapMin");
  }
  if ("attentionCap" in w) {
    if (inRange(w.attentionCap, [1, 50]) && Number.isInteger(w.attentionCap)) cfg.wake.attentionCap = w.attentionCap as number;
    else dropped.push("wake.attentionCap");
  }
  if ("windows" in w) {
    const ww = parseWindowWake(w.windows, dropped);
    if (Object.keys(ww).length) cfg.wake.windows = ww;
  }
  if (cfg.triggers.edgeRearmPct < cfg.triggers.edgePct) {
    cfg.triggers.edgeRearmPct = 2 * cfg.triggers.edgePct;
    dropped.push("triggers.edgeRearmPct (below edgePct; set to twice it)");
  }
  if (typeof raw.updatedAt === "string") cfg.updatedAt = raw.updatedAt.slice(0, 40);
  return { config: cfg, dropped };
}

/** The effective config as people write it (minutes and hours), for the feed and the API. */
export function configView(c: RadarConfig) {
  const { cooldownMs, ...rest } = c.triggers;
  return {
    updatedAt: c.updatedAt ?? null,
    triggers: { ...rest, cooldownMin: Object.fromEntries(Object.entries(cooldownMs).map(([k, v]) => [k, v / M])) },
    sweep: { resetPct: c.sweep.resetPct, flatFundingApr: c.sweep.flatFundingApr, expireHours: c.sweep.expireMs / (60 * M), peakLookbackHours: c.sweep.peakLookbackMs / (60 * M) },
    wake: c.wake,
    narratives: c.narratives,
    forced: c.forced,
    timing: c.timing,
  };
}

// ---------- account profiles ----------

/** One account the reader sizes for. Only id and platform are required; everything else is the reader's to use. */
export type AccountProfile = {
  id: string;
  platform: string;
  label?: string;
  [k: string]: unknown;
};
/** `plan`: the repo path of the account plan (roles, payout cadence), passed to the reader with every signal. */
export type Profiles = { updatedAt?: string; plan?: string; accounts: AccountProfile[] };

const PROFILE_MAX_BYTES = 4_000;

/** Parse radar/profiles.json. Keeps every account with an id and a platform, as written (each up to 4 KB), and the plan path. */
export function parseProfiles(text: string): { profiles: Profiles; dropped: string[] } {
  const raw = obj(JSON.parse(text));
  const dropped: string[] = [];
  const accounts: AccountProfile[] = [];
  for (const a of Array.isArray(raw.accounts) ? raw.accounts : []) {
    const o = obj(a);
    const ok = typeof o.id === "string" && o.id.length > 0 && o.id.length <= 60 && typeof o.platform === "string" && o.platform.length > 0 && o.platform.length <= 60;
    if (!ok || JSON.stringify(o).length > PROFILE_MAX_BYTES) {
      dropped.push(`account ${String(o.id)}`);
      continue;
    }
    accounts.push(o as AccountProfile);
  }
  const plan = typeof raw.plan === "string" && raw.plan.length > 0 ? { plan: raw.plan.slice(0, 120) } : {};
  return { profiles: { ...(typeof raw.updatedAt === "string" ? { updatedAt: raw.updatedAt.slice(0, 40) } : {}), ...plan, accounts }, dropped };
}
