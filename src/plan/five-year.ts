// How far prop payouts plus an own account can get by the end of 2029, against the 2025 benchmark ($15.45M).
//
// Prop capital is capped: $200K combined at Breakout / Kraken Prop and $300K funded at Propr (rules read 1 Dec 2026;
// neither firm publishes a scaling plan). Payouts are 80% of profit. They go to his own account, which compounds at
// a yearly multiple m (1.0 = cash, 3.7 = the 2025 flip at 1x shorts / 2x longs, 6.2 = at 2x / 3x cross).
//
// Run: bun run src/plan/five-year.ts

const BENCHMARK = 15_450_000;
const SPLIT = 0.8;
// Funded capital through the year: the ramp from today's 10K Breakout + 25K Propr eval to the caps.
const FUNDED: Record<number, number> = { 2027: 300_000, 2028: 500_000, 2029: 500_000 };
const YEARS = [2027, 2028, 2029];

export function project(propReturn: number, m: number, seed = 0): { byYear: Record<number, number>; payouts: number } {
  let own = seed;
  let payouts = 0;
  const byYear: Record<number, number> = {};
  for (const y of YEARS) {
    const p = FUNDED[y] * propReturn * SPLIT;
    payouts += p;
    // Half the year's payouts arrive in time to compound with the rest of the account.
    own = own * m + p * (0.5 + 0.5 * m);
    byYear[y] = Math.round(own);
  }
  return { byYear, payouts: Math.round(payouts) };
}

// Own capital on 1 Jan 2027 that reaches the benchmark by end-2029 at multiple m with the same payouts.
export function seedNeeded(propReturn: number, m: number): number {
  const withoutSeed = project(propReturn, m).byYear[2029];
  return Math.max(0, Math.round((BENCHMARK - withoutSeed) / m ** 3));
}

if (import.meta.main) {
  const rs = [0.1, 0.25, 0.5];
  const ms = [1.0, 1.5, 2.0, 3.0, 3.7];
  console.log("prop/yr  own m   payouts 27-29   own acct end-2029   share of 15.45M   seed needed 1 Jan 2027");
  for (const r of rs) for (const m of ms) {
    const { byYear, payouts } = project(r, m);
    const end = byYear[2029];
    console.log(
      `${String(r * 100).padStart(5)}%  ${m.toFixed(1).padStart(5)}  ${("$" + payouts.toLocaleString()).padStart(14)}  ` +
      `${("$" + end.toLocaleString()).padStart(18)}  ${((end / BENCHMARK) * 100).toFixed(1).padStart(15)}%  ` +
      `${("$" + seedNeeded(r, m).toLocaleString()).padStart(22)}`,
    );
  }
}
