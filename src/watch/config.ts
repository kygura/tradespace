// What the watch measures against and how loud it is, from files on the control branch, so the interpretation layer
// or Nicolás can change them without a deploy. The code holds starting values only.
//
//   radar/config.json    thresholds (triggers, sweep) and the wake (severity, quiet hours, gap). Any key left out keeps
//                        its default; a value out of range is dropped and named.
//   radar/goals.json     his goals and standing notes in his words, each with a version and an author. The watch only
//                        carries them to the reader: Claude turns them into zones, thresholds and profiles.
//   radar/profiles.json  account profiles: platform, size, drawdown rules, leverage options, risk per trade, minimum
//                        R:R. The watch never sizes or trades; it carries them to the reader with the regime.
//
// Both are parsed here and never throw on content: a bad file keeps the defaults (config) or nothing (profiles), and
// the reason goes into the feed.
import { DEFAULT_SWEEP, type SweepConfig } from "./sweep.ts";
import { DEFAULT_TRIGGERS, type Triggers } from "./triggers.ts";
import type { RadarEvent, Severity } from "./types.ts";

const M = 60_000;

export type WakeOverride = { minSeverity?: Severity; quiet?: string | null; minGapMin?: number };
/** `coins`: the watchlist; left out, the watch keeps RADAR_COINS (or the scan's core list). */
export type RadarConfig = { updatedAt?: string; triggers: Triggers; sweep: SweepConfig; wake: WakeOverride; coins?: string[] };

export const defaultConfig = (): RadarConfig => ({ triggers: structuredClone(DEFAULT_TRIGGERS), sweep: structuredClone(DEFAULT_SWEEP), wake: {} });

export const COIN_RE = /^[A-Z0-9]{1,15}$/;
export const WATCHLIST_MAX = 25;
const CONFIG_KEYS = new Set(["updatedAt", "triggers", "sweep", "wake", "watch"]);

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
  liqUsd: [1_000, 1e10],
  liqOneSided: [0.5, 1],
};
const SWEEP_RANGE: Record<"resetPct" | "flatFundingApr" | "expireHours" | "peakLookbackHours", [number, number]> = {
  resetPct: [0.5, 50],
  flatFundingApr: [0, 500],
  expireHours: [1, 96],
  peakLookbackHours: [0.5, 48],
};

const inRange = (x: unknown, [lo, hi]: [number, number]): x is number => typeof x === "number" && Number.isFinite(x) && x >= lo && x <= hi;
const obj = (x: unknown): Record<string, unknown> => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {});

/** Parse radar/config.json over the defaults. Throws only on text that is not JSON. */
export function parseConfig(text: string): { config: RadarConfig; dropped: string[] } {
  const raw = obj(JSON.parse(text));
  const cfg = defaultConfig();
  const dropped: string[] = [];
  for (const k of Object.keys(raw)) if (!CONFIG_KEYS.has(k)) dropped.push(k);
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
  const watch = obj(raw.watch);
  for (const k of Object.keys(watch)) if (k !== "coins") dropped.push(`watch.${k}`);
  if ("coins" in watch) {
    const c = watch.coins;
    const list = Array.isArray(c) ? [...new Set(c.filter((x): x is string => typeof x === "string").map((x) => x.trim().toUpperCase()))] : [];
    if (Array.isArray(c) && list.length && list.length <= WATCHLIST_MAX && list.length === c.length && list.every((x) => COIN_RE.test(x))) cfg.coins = list;
    else dropped.push("watch.coins");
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
    watch: { coins: c.coins ?? null },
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
export type Profiles = { updatedAt?: string; accounts: AccountProfile[] };

const PROFILE_MAX_BYTES = 4_000;

/** Parse radar/profiles.json. Keeps every account with an id and a platform, as written (each up to 4 KB). */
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
  return { profiles: { ...(typeof raw.updatedAt === "string" ? { updatedAt: raw.updatedAt.slice(0, 40) } : {}), accounts }, dropped };
}

// ---------- goals and notes ----------

/** One goal or standing note, in his words. `version` counts its own edits; the file's `version` counts every write. */
export type Goal = { id: string; text: string; scope?: string; status: "active" | "done"; author: string; createdAt: string; updatedAt: string; version: number };
export type Goals = { updatedAt?: string; version: number; entries: Goal[] };

export const GOAL_TEXT_MAX = 1_000;
export const GOALS_MAX = 50;

/** Parse radar/goals.json, keeping every entry that holds together. */
export function parseGoals(text: string): { goals: Goals; dropped: string[] } {
  const raw = obj(JSON.parse(text));
  const dropped: string[] = [];
  const entries: Goal[] = [];
  for (const e of Array.isArray(raw.entries) ? raw.entries : []) {
    const o = obj(e);
    const ok =
      typeof o.id === "string" && /^[a-z0-9-]{1,40}$/.test(o.id) && typeof o.text === "string" && o.text.trim().length > 0 && o.text.length <= GOAL_TEXT_MAX && (o.status === "active" || o.status === "done") && typeof o.author === "string" && typeof o.createdAt === "string" && typeof o.updatedAt === "string" && Number.isInteger(o.version) && (o.scope === undefined || (typeof o.scope === "string" && o.scope.length <= 60));
    if (!ok || entries.length >= GOALS_MAX) {
      dropped.push(`goal ${String(o.id)}`);
      continue;
    }
    entries.push(o as unknown as Goal);
  }
  return { goals: { ...(typeof raw.updatedAt === "string" ? { updatedAt: raw.updatedAt.slice(0, 40) } : {}), version: Number.isInteger(raw.version) ? (raw.version as number) : 0, entries }, dropped };
}
