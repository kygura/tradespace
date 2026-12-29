// Where the on-chain listener's alerts go (docs/onchain.md):
//   - the signal queue (src/watch/queue.ts), as `onchain` desk items: queued already reviewed and `recordOnly` in record
//     mode, so no wake carries them and the unreviewed list leaves them out, but the timing layer and the routine can
//     read them (GET /api/v1/signals?recordOnly=1). Low alerts stay off the queue (its 500 items are shared).
//   - onchain:alerts and onchain:stats in the store: the newest alerts with their graded outcomes, and the per-check hit
//     rates, for the CLI and for whoever decides which check earns the right to wake.
//   - in wake mode only: a medium or high alert carrying a check listed in `wakeChecks` is queued unreviewed (the wake
//     policy takes it from there), and a high one against the coin's BIAS in the LTF document asks for an early LTF
//     rewrite (desk:frame:ltf:early, src/desk/frames.ts).
import type { Kv } from "../journal/store.ts";
import type { EarlyRequest } from "../desk/frames.ts";
import { askEarly, biasOf, readResearch, researchRules } from "../desk/research.ts";
import { appendItems, deskItem, type QueuedSignal } from "../watch/queue.ts";
import type { OnchainConfig, OnchainMode } from "./config.ts";
import { baseCoin, type Alert, type Stats } from "./outcome.ts";

export const ALERTS_KEY = "onchain:alerts";
export const STATS_KEY = "onchain:stats";
export const ALERTS_KV_MAX = 300;

const usd = (n: number) => (n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : `$${Math.round(n / 1e3)}k`);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const WHY: Record<string, string> = { lev_conviction: "high leverage", fresh_wallet: "fresh wallet", deposit_then_open: "funded just before", wallet_cluster: "cluster of wallets", hip3_offhours: "outside US cash hours" };

/** One line: who, what, how big against the coin, and which checks fired. */
export function alertText(a: Alert): string {
  const f = a.facts;
  const share = typeof f.oiShare === "number" ? ` (${(f.oiShare * 100).toFixed(2)}% of OI)` : "";
  const lev = typeof f.lev === "number" ? `, ${f.lev.toFixed(0)}x of account` : "";
  const why = a.checks.filter((c) => c !== "whale_open").map((c) => WHY[c] ?? c);
  return `${baseCoin(a.coin)}: ${short(a.address)} opened ${usd(Number(f.positionUsd) || 0)} ${a.side}${share}${lev}${why.length ? `; ${why.join(", ")}` : ""}`;
}

/** Whether this alert may wake the desk: wake mode, medium or high, carrying a check that earned it. */
export const mayWake = (a: Alert, mode: OnchainMode, cfg: OnchainConfig) => mode === "wake" && a.severity !== "low" && a.checks.some((c) => cfg.wakeChecks.includes(c));

export function alertItem(a: Alert, mode: OnchainMode, cfg: OnchainConfig): QueuedSignal {
  const at = new Date(a.t).toISOString();
  return deskItem({ kind: "onchain", severity: a.severity, coin: baseCoin(a.coin), text: alertText(a), at, id: `onchain-${a.id}`, recordOnly: !mayWake(a, mode, cfg), detail: { market: a.coin, address: a.address, side: a.side, px: a.px, checks: a.checks, facts: a.facts, cluster: a.cluster ?? null, detectedAt: new Date(a.detectedAt).toISOString() } });
}

/** The alerts that go on the queue: medium and high. */
export const queued = (alerts: readonly Alert[], mode: OnchainMode, cfg: OnchainConfig) => alerts.filter((a) => a.severity !== "low").map((a) => alertItem(a, mode, cfg));

/** Asks for an early rewrite of the coin's LTF research when a high alert that may wake stands against its bias.
 * Returns the request written, or null. */
export async function earlyLtf(kv: Kv, a: Alert, mode: OnchainMode, cfg: OnchainConfig, now: number): Promise<EarlyRequest | null> {
  if (a.severity !== "high" || !mayWake(a, mode, cfg)) return null;
  const coin = baseCoin(a.coin);
  const bias = biasOf(await readResearch(kv), coin, "ltf", researchRules(process.env), now);
  if (!bias || bias === "flat" || bias === a.side) return null;
  const req: EarlyRequest = { at: new Date(now).toISOString(), id: a.id, reason: `on-chain ${a.side} against the ${bias} bias: ${alertText(a)}` };
  await askEarly(kv, coin, "ltf", req);
  return req;
}

/** Writes new alerts to the queue (one compare-and-set) and the early-rewrite requests they call for. */
export async function publishAlerts(kv: Kv, fresh: readonly Alert[], mode: OnchainMode, cfg: OnchainConfig, now: number): Promise<{ queued: number; early: number }> {
  const items = queued(fresh, mode, cfg);
  const n = items.length ? await appendItems(kv, items, new Date(now).toISOString()) : 0;
  let early = 0;
  for (const a of fresh) if (await earlyLtf(kv, a, mode, cfg, now).catch(() => null)) early++;
  return { queued: n, early };
}

/** The newest alerts and the stats, for the CLI and the routine. */
export async function writeRecord(kv: Kv, alerts: readonly Alert[], stats: Stats): Promise<void> {
  await kv.set(ALERTS_KEY, { at: stats.at, items: [...alerts].sort((a, z) => z.t - a.t).slice(0, ALERTS_KV_MAX) });
  await kv.set(STATS_KEY, stats);
}
