// The funding path: Breakout eval -> pass -> funded -> payouts (converted to USDC) -> buy Propr evaluation accounts.
// Pure: takes accounts and ledger states, returns numbers and a text summary.
import type { AccountState, DeskAccount } from "./types.ts";

export interface PathOpts {
  /** Payout split to the trader, % (both Breakout accounts: 80). */
  payoutSplitPct?: number;
  /** USD price per Propr evaluation size, e.g. {"25k": 250}; null/missing = unknown (placeholders in radar/desk-accounts.json). */
  proprEvalPrices?: Record<string, number | null>;
  /** Propr's aggregate limits per trader (rulebook section 17): challenge accounts up to 200,000 of account value at once,
   * funded accounts up to 300,000 of balance. Existing Propr accounts count against them. */
  proprChallengeCapUsd?: number;
  proprFundedCapUsd?: number;
  /** USDC already withdrawn and sitting in the owner's wallet. */
  usdcInWallet?: number;
  /** Firm days with a fill or close, per account id (ledger's daysTraded). */
  daysTraded?: Record<string, number>;
}

export interface AccountPath {
  accountId: string;
  label: string;
  stage: DeskAccount["stage"];
  profitUsd: number;
  /** Progress to the target, 0..1+ (null when funded / no target). */
  progress: number | null;
  targetLeftUsd: number | null;
  daysTraded: number;
  minTradingDays: number | null;
  /** Payout available now: only a funded account pays out (profit x split). */
  payoutNowUsd: number;
  /** What passing would earn at the split if the account ended at its target. */
  payoutIfPassedUsd: number | null;
}

export interface PathStatus {
  accounts: AccountPath[];
  usdcFromPayouts: number;
  usdcAvailable: number;
  /** Per Propr size: price and how many can be bought; count null when the price is unknown. */
  propr: { size: string; priceUsd: number | null; canBuy: number | null }[];
  /** Best single answer: the count of the largest-priced affordable eval, or null when nothing is priced. */
  headline: string;
}

export function pathStatus(accounts: DeskAccount[], states: AccountState[], opts: PathOpts = {}): PathStatus {
  const split = (opts.payoutSplitPct ?? 80) / 100;
  const out: AccountPath[] = [];
  for (const a of accounts.filter((x) => x.platform === "breakout" && (x.enabled || states.some((s) => s.accountId === x.id)))) {
    const s = states.find((x) => x.accountId === a.id);
    const balance = s?.balance ?? a.size;
    const profit = balance - a.size;
    const t = a.rules.targetPct;
    const targetUsd = t == null ? null : (a.size * t) / 100;
    out.push({
      accountId: a.id,
      label: a.label,
      stage: a.stage,
      profitUsd: Math.round(profit * 100) / 100,
      progress: targetUsd == null ? null : Math.round((profit / targetUsd) * 1000) / 1000,
      targetLeftUsd: targetUsd == null ? null : Math.max(0, Math.round((targetUsd - profit) * 100) / 100),
      daysTraded: opts.daysTraded?.[a.id] ?? (s as { daysTraded?: string[] } | undefined)?.daysTraded?.length ?? 0,
      minTradingDays: a.rules.minTradingDays ?? null,
      payoutNowUsd: a.stage === "funded" ? Math.round(Math.max(0, profit) * split * 100) / 100 : 0,
      payoutIfPassedUsd: targetUsd == null ? null : Math.round(targetUsd * split * 100) / 100,
    });
  }
  const fromPayouts = out.reduce((t, x) => t + x.payoutNowUsd, 0);
  const usdc = Math.round((fromPayouts + (opts.usdcInWallet ?? 0)) * 100) / 100;
  const sizeOf = (stage: string) => accounts.filter((a) => a.platform === "propr" && a.enabled && a.stage === stage).reduce((t, a) => t + a.size, 0);
  // A new challenge needs room under the challenge cap now, and under the funded cap once every open challenge passes.
  const capLeft = Math.min((opts.proprChallengeCapUsd ?? 200_000) - sizeOf("eval"), (opts.proprFundedCapUsd ?? 300_000) - sizeOf("funded") - sizeOf("eval"));
  const propr = Object.entries(opts.proprEvalPrices ?? {}).map(([size, price]) => {
    const p = typeof price === "number" && price > 0 ? price : null;
    const k = Number(/^(\d+(?:\.\d+)?)k/i.exec(size)?.[1] ?? NaN) * 1000;
    const byCap = Number.isFinite(k) && k > 0 ? Math.floor(Math.max(0, capLeft) / k) : Infinity;
    return { size, priceUsd: p, canBuy: p == null ? null : Math.min(Math.floor(usdc / p), byCap) };
  });
  const priced = propr.filter((x) => x.priceUsd != null);
  const headline = priced.length ? priced.map((x) => `${x.canBuy} x Propr ${x.size.toUpperCase()}`).join(" or ") : "Propr eval prices not set (radar/desk-accounts.json proprEvalPrices)";
  return { accounts: out, usdcFromPayouts: Math.round(fromPayouts * 100) / 100, usdcAvailable: usdc, propr, headline };
}

const usd = (x: number) => `$${x.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

/** Short multi-line summary for an alert or the CLI. */
export function pathText(p: PathStatus): string {
  const rows = p.accounts.map((a) => {
    const prog = a.progress == null ? "funded" : `${Math.round(a.progress * 100)}% of target, ${usd(a.targetLeftUsd ?? 0)} left`;
    const days = a.minTradingDays ? `${a.daysTraded}/${a.minTradingDays} days` : `${a.daysTraded} days`;
    const pay = a.payoutNowUsd > 0 ? `payout ${usd(a.payoutNowUsd)}` : a.payoutIfPassedUsd != null ? `a target-sized gain once funded pays ${usd(a.payoutIfPassedUsd)}` : "no payout yet";
    return `${a.label}: P&L ${usd(a.profitUsd)}, ${prog}, ${days}, ${pay}`;
  });
  const buy = p.propr.map((x) => (x.priceUsd == null ? `${x.size.toUpperCase()}: price unknown` : `${x.size.toUpperCase()} ${usd(x.priceUsd)}: can buy ${x.canBuy}`));
  return [...rows, `USDC available ${usd(p.usdcAvailable)} (payouts ${usd(p.usdcFromPayouts)})`, ...buy, `Can buy: ${p.headline}`].join("\n");
}
