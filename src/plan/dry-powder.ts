// Dry powder: how much liquid cash prop payouts can build before the next bull season, and how big a speculation
// bankroll that gives. His goal (1 Dec 2026): use prop payouts to stack cash now so that in the bull season (like
// 2021 and 2024) there is money to play memecoins, spot and other high-leverage bets that aren't perps.
//
// Model, quarterly from Q1 2027 to Q4 2029:
// - Funded capital ramps to the caps: $200K Breakout/Kraken Prop + $300K Propr (rules read 1 Dec 2026).
// - Prop return r a year on funded capital (2025 flip under prop rules: 14-25% flat, 30-55% pyramided).
// - Propr: every payout sweeps all profit (forced), 80% to him, USDC on Ethereum to his own wallet.
// - Kraken/Breakout: partial payouts allowed and profit can stay. A share k of each quarter's profit is left in the
//   account; risk limits are % of balance, so it compounds at r, but it stays on the firm's book. The rest is paid
//   out (80%) to his Kraken wallet. Whether retained profit above $200K counts against the cap is unconfirmed.
// - Evaluation costs come out of the first payouts: ~$3.8K for the mix, doubled for failed attempts.
// - Stablecoin yield on the cash is not counted.
//
// Timing (docs/five-year-plan.md, section 4): the bankroll is read at the midpoint of each bull-start scenario
// (early Q3 2027, base Q2 2028, late Q2 2029) and weighted by the scenario odds.
//
// Run: bun run src/plan/dry-powder.ts

export type Ramp = { name: string; kraken: number[]; propr: number[] }; // funded capital per quarter, Q1 2027 onward
export const QUARTERS = [
  "Q1 27", "Q2 27", "Q3 27", "Q4 27",
  "Q1 28", "Q2 28", "Q3 28", "Q4 28",
  "Q1 29", "Q2 29", "Q3 29", "Q4 29",
];
const full = (head: number[], cap: number) => [...head, ...Array(QUARTERS.length - head.length).fill(cap)];
export const RAMPS: Ramp[] = [
  // Full: Kraken 200K and Propr 300K funded by mid-2027.
  { name: "full", kraken: full([100e3], 200e3), propr: full([50e3, 200e3], 300e3) },
  // Slow: about half the caps through 2027 (failed evaluations, Propr kept small), full from 2028.
  { name: "slow", kraken: full([50e3, 100e3, 100e3, 100e3], 200e3), propr: full([25e3, 50e3, 100e3, 150e3], 300e3) },
];
const SPLIT = 0.8;
const EVAL_COST = 7_600;

// Bull-start scenarios (speculation, section 4): the quarter used is the midpoint of each window.
export const TIMING = [
  { name: "early (Q2-Q4 2027)", q: "Q3 27", p: 0.3 },
  { name: "base (2028)", q: "Q2 28", p: 0.45 },
  { name: "late (2029+)", q: "Q2 29", p: 0.25 },
];

export function run(ramp: Ramp, r: number, k: number) {
  const rq = r / 4;
  let cash = -EVAL_COST; // in his wallets, after evaluation costs
  let retained = 0; // profit left in the Kraken account (gross)
  const out: { q: string; cash: number; onKraken: number }[] = [];
  ramp.kraken.forEach((base, i) => {
    const kProfit = (base + retained) * rq;
    retained += kProfit * k;
    cash += kProfit * (1 - k) * SPLIT;
    cash += ramp.propr[i]! * rq * SPLIT;
    out.push({ q: QUARTERS[i]!, cash: Math.round(cash), onKraken: Math.round(retained * SPLIT) });
  });
  return out;
}

const usd = (n: number) => "$" + Math.round(n).toLocaleString();
const at = (rows: ReturnType<typeof run>, q: string) => rows.find((x) => x.q === q)!.cash;

if (import.meta.main) {
  const pick = ["Q3 27", "Q4 27", "Q2 28", "Q4 28", "Q2 29", "Q4 29"];
  console.log(
    "ramp  prop/yr  kept on Kraken" + pick.map((p) => `cash by ${p}`.padStart(16)).join("") + "   + yours on Kraken Q4 28",
  );
  for (const ramp of RAMPS) for (const r of [0.15, 0.25, 0.4]) for (const k of [0, 0.5]) {
    const rows = run(ramp, r, k);
    const cells = pick.map((p) => usd(at(rows, p)).padStart(16)).join("");
    console.log(
      `${ramp.name.padEnd(5)} ${String(r * 100).padStart(6)}%  ${String(k * 100).padStart(12)}%${cells}   ${usd(rows[7]!.onKraken)}`,
    );
  }

  console.log("\nBankroll when the bull starts, by timing scenario (all payouts withdrawn):");
  console.log(
    "ramp  prop/yr" + TIMING.map((t) => `${t.name} ${(t.p * 100).toFixed(0)}%`.padStart(26)).join("") + "     odds-weighted",
  );
  for (const ramp of RAMPS) for (const r of [0.15, 0.25, 0.4]) {
    const rows = run(ramp, r, 0);
    const vals = TIMING.map((t) => at(rows, t.q));
    const weighted = TIMING.reduce((s, t, i) => s + t.p * vals[i]!, 0);
    console.log(
      `${ramp.name.padEnd(5)} ${String(r * 100).padStart(6)}%` + vals.map((v) => usd(v).padStart(26)).join("") +
        usd(weighted).padStart(18),
    );
  }
}
