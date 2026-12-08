// The on-chain listener's settings (docs/onchain.md). Starting values from the design note: every size gate is
// relative (a coin's own taker-size distribution, its open interest), never a fixed price level, and long and short
// are treated alike. Times are timeframes ("15m", "1h", "4h"). radar/onchain.json overrides any key without a deploy;
// ONCHAIN sets the mode.
import { parseTimeframe } from "../timeframe.ts";

type Env = Record<string, string | undefined>;

/** off: no listener. record: alerts are recorded (state file, onchain:alerts, reviewed items on the signal queue) and
 * graded, and never wake the desk. wake: the checks listed in `wakeChecks` may queue an unreviewed item and, when high
 * and against the LTF bias, ask for an early LTF rewrite. */
export type OnchainMode = "off" | "record" | "wake";

export const CHECKS = ["whale_open", "lev_conviction", "fresh_wallet", "deposit_then_open", "wallet_cluster", "hip3_offhours"] as const;
export type Check = (typeof CHECKS)[number];

export type OnchainConfig = {
  /** Dexes to listen to: "" is the main perps, "xyz" the HIP-3 stock and commodity perps. */
  dexes: string[];
  /** whale_open: the taker-size quantile of the coin's own rolling distribution (0.999 = p99.9). */
  sizeQuantile: number;
  /** How long the size distribution looks back, and how many taker orders it needs before it gates anything. */
  sizeWindow: string;
  minSamples: number;
  /** One address's taker flow on a coin summed over this window also counts as one big order. */
  flowWindow: string;
  /** whale_open: the position after the fills as a share of the coin's open interest (main perps, HIP-3). */
  oiShare: number;
  oiShareHip3: number;
  /** lev_conviction: position value over account value, and the position's share of open interest. */
  levMin: number;
  levOiShare: number;
  /** Liquidation closer than this many 1h ranges (from the trade stream) raises the severity one step. */
  liqRanges: number;
  /** fresh_wallet: first ledger entry younger than this, or fewer fills than this. */
  freshAge: string;
  freshFills: number;
  /** deposit_then_open: money in within this window before the first opening fill, at least this share of the margin. */
  depositWindow: string;
  depositMarginShare: number;
  /** wallet_cluster: this many flagged wallets, same coin and side, within the window. */
  clusterWallets: number;
  clusterWindow: string;
  /** hip3_offhours: a calendar event this close raises the severity. */
  eventWindow: string;
  /** The position must still hold this share of its size this long after detection, or nothing is recorded. */
  persistAfter: string;
  persistShare: number;
  /** One alert per address, coin and side per window. */
  dedupeWindow: string;
  /** A quiet hour (notional under this share of the coin's median hour) doubles the size gate. */
  quietShare: number;
  /** Info-API weight per minute the listener may spend (the IP's limit is 1200, shared with the watch). */
  weightPerMin: number;
  /** Forward returns graded at these horizons; a shock headline within the last one counts as followed. */
  horizons: string[];
  /** Checks that may wake the desk in wake mode (each must first earn it on its hit rate). */
  wakeChecks: Check[];
  /** Addresses the operator marks as not informative (a known market maker, his own). */
  exclude: string[];
};

export const DEFAULT_ONCHAIN: OnchainConfig = {
  dexes: ["", "xyz"],
  sizeQuantile: 0.999,
  sizeWindow: "7d",
  minSamples: 5000,
  flowWindow: "15m",
  oiShare: 0.005,
  oiShareHip3: 0.01,
  levMin: 10,
  levOiShare: 0.0025,
  liqRanges: 2,
  freshAge: "72h",
  freshFills: 50,
  depositWindow: "1h",
  depositMarginShare: 0.5,
  clusterWallets: 3,
  clusterWindow: "1h",
  eventWindow: "24h",
  persistAfter: "15m",
  persistShare: 0.5,
  dedupeWindow: "4h",
  quietShare: 0.5,
  weightPerMin: 600,
  horizons: ["1h", "4h", "24h"],
  wakeChecks: [],
  exclude: [],
};

export function onchainMode(env: Env): OnchainMode {
  const m = env.ONCHAIN?.trim().toLowerCase();
  return m === "off" || m === "wake" ? m : "record";
}

const TF_KEYS = ["sizeWindow", "flowWindow", "freshAge", "depositWindow", "clusterWindow", "eventWindow", "persistAfter", "dedupeWindow"] as const;
const NUM_KEYS = ["sizeQuantile", "minSamples", "oiShare", "oiShareHip3", "levMin", "levOiShare", "liqRanges", "freshFills", "depositMarginShare", "clusterWallets", "persistShare", "quietShare", "weightPerMin"] as const;

/** radar/onchain.json over the defaults. A key that doesn't parse is dropped and named, the default kept. Pure. */
export function parseOnchainConfig(text: string | null): { config: OnchainConfig; dropped: string[] } {
  const config = structuredClone(DEFAULT_ONCHAIN);
  const dropped: string[] = [];
  if (!text?.trim()) return { config, dropped };
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { config, dropped: ["the file (not JSON)"] };
  }
  if (!raw || typeof raw !== "object") return { config, dropped: ["the file (not an object)"] };
  for (const k of TF_KEYS) {
    if (raw[k] === undefined) continue;
    if (typeof raw[k] === "string" && parseTimeframe(raw[k] as string)) config[k] = raw[k] as string;
    else dropped.push(k);
  }
  for (const k of NUM_KEYS) {
    if (raw[k] === undefined) continue;
    const v = Number(raw[k]);
    if (Number.isFinite(v) && v > 0) config[k] = v;
    else dropped.push(k);
  }
  if (!(config.sizeQuantile < 1)) (config.sizeQuantile = DEFAULT_ONCHAIN.sizeQuantile), dropped.push("sizeQuantile");
  const strs = (k: "dexes" | "exclude", ok: (s: string) => boolean) => {
    if (raw[k] === undefined) return;
    if (Array.isArray(raw[k]) && (raw[k] as unknown[]).every((s) => typeof s === "string" && ok(s))) config[k] = (raw[k] as string[]).map((s) => (k === "exclude" ? s.toLowerCase() : s));
    else dropped.push(k);
  };
  strs("dexes", (s) => /^[a-z0-9]*$/.test(s));
  strs("exclude", (s) => /^0x[0-9a-fA-F]{40}$/.test(s));
  if (raw.horizons !== undefined) {
    if (Array.isArray(raw.horizons) && raw.horizons.length && raw.horizons.every((s) => typeof s === "string" && parseTimeframe(s))) config.horizons = raw.horizons as string[];
    else dropped.push("horizons");
  }
  if (raw.wakeChecks !== undefined) {
    if (Array.isArray(raw.wakeChecks) && raw.wakeChecks.every((s) => (CHECKS as readonly unknown[]).includes(s))) config.wakeChecks = raw.wakeChecks as Check[];
    else dropped.push("wakeChecks");
  }
  return { config, dropped };
}

/** A timeframe setting in ms. Settings are checked when parsed, so this never falls back in practice. */
export const ms = (tf: string) => (parseTimeframe(tf) ?? 60) * 60_000;
