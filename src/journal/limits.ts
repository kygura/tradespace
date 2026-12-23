// His own hard limits. Tightening applies at once; loosening waits 24 hours, so a limit can't be talked down in the
// heat of a trade.

export type Limits = {
  /** Risk per trade on majors, % of the account. Other alts take 0.7× or 0.5× of it; halved below −4%. */
  riskBreakout: number;
  riskPropr: number;
  /** Total risk open on one account, %. */
  openRisk: number;
  /** Total risk open in one direction on one account, %: crypto falls and rises together, so three longs are close to
   * one bigger long. Never above openRisk. */
  sameSideRisk: number;
  /** Own day stop: % lost, or this many losing trades, per account. */
  dayLossPct: number;
  dayLosses: number;
  /** Own week stop, % per account (weeks start Monday 00:00 UTC). */
  weekLossPct: number;
  /** Planned reward to risk for full size. Under it the risk cap shrinks linearly, down to 0 at rrFloor. */
  minRR: number;
  /** Hard floor: an R:R under this blocks. */
  rrFloor: number;
  /** Minutes with no new entry after a losing trade closes, either account. */
  cooldownMin: number;
  /** One alt (anything but BTC, ETH, SOL) open at a time across both accounts. */
  oneAlt: boolean;
  /** Most a written plan may lose at its stop, at full fill, % of the account. */
  planRiskPct: number;
  /** Hours with no new entry on a coin after it stops out. */
  coinCooldownHours: number;
};

export const LIMITS_DEFAULT: Limits = { riskBreakout: 0.5, riskPropr: 0.75, openRisk: 1, sameSideRisk: 0.75, dayLossPct: 1.5, dayLosses: 2, weekLossPct: 3, minRR: 2, rrFloor: 1.2, cooldownMin: 30, oneAlt: true, planRiskPct: 1, coinCooldownHours: 4 };
export const LOOSEN_DELAY_MS = 24 * 3_600_000;

type NumKey = Exclude<keyof Limits, "oneAlt">;
/** key, min, max, integer, which way is tighter */
const NUM: Array<[NumKey, number, number, boolean, "down" | "up"]> = [
  ["riskBreakout", 0.05, 2, false, "down"],
  ["riskPropr", 0.05, 2, false, "down"],
  ["openRisk", 0.1, 3, false, "down"],
  ["sameSideRisk", 0.1, 3, false, "down"],
  ["dayLossPct", 0.25, 3, false, "down"],
  ["dayLosses", 1, 5, true, "down"],
  ["weekLossPct", 0.5, 6, false, "down"],
  ["minRR", 1, 5, false, "up"],
  ["rrFloor", 0.5, 5, false, "up"],
  ["cooldownMin", 0, 240, true, "up"],
  ["planRiskPct", 0.1, 2, false, "down"],
  ["coinCooldownHours", 0, 48, true, "up"],
];

export type GateDoc = { limits: Limits; pending: { limits: Limits; effectiveAt: string } | null; updatedAt: string | null };
export const GATE_DOC_DEFAULT: GateDoc = { limits: { ...LIMITS_DEFAULT }, pending: null, updatedAt: null };

export function cleanLimits(raw: unknown): Limits {
  const o: Limits = { ...LIMITS_DEFAULT };
  if (!raw || typeof raw !== "object") return o;
  const r = raw as Record<string, unknown>;
  for (const [k, lo, hi, int] of NUM) {
    const n = typeof r[k] === "number" ? (r[k] as number) : Number(r[k]);
    if (r[k] == null || r[k] === "" || !Number.isFinite(n)) continue;
    o[k] = Math.min(hi, Math.max(lo, int ? Math.round(n) : n));
  }
  if (typeof r.oneAlt === "boolean") o.oneAlt = r.oneAlt;
  o.rrFloor = Math.min(o.rrFloor, o.minRR);
  // Limits saved before this one existed: three quarters of the open-risk cap, and room for one full-size trade.
  if (r.sameSideRisk == null || r.sameSideRisk === "") o.sameSideRisk = Math.round(Math.max(0.75 * o.openRisk, o.riskPropr, o.riskBreakout) * 100) / 100;
  o.sameSideRisk = Math.min(o.sameSideRisk, o.openRisk);
  return o;
}

/** The limits in force now: a pending loosening counts once its time has come. */
export function limitsNow(doc: GateDoc, now: number): Limits {
  const p = doc.pending;
  if (p && Date.parse(p.effectiveAt) <= now) return cleanLimits(p.limits);
  return cleanLimits(doc.limits);
}

/** A pending loosening still waiting, or null. */
export const pendingLoosen = (doc: GateDoc, now: number) => (doc.pending && Date.parse(doc.pending.effectiveAt) > now ? doc.pending : null);

/** Is `want` looser than `cur` on any limit? */
export function isLooser(cur: Limits, want: Limits): boolean {
  for (const [k, , , , dir] of NUM) if (dir === "down" ? want[k] > cur[k] + 1e-9 : want[k] < cur[k] - 1e-9) return true;
  return cur.oneAlt && !want.oneAlt;
}

/** Save new limits: every tighter value applies at once; if anything loosens, the whole set waits 24 hours. */
export function saveLimits(doc: GateDoc, raw: unknown, now: number): { doc: GateDoc; applied: "now" | "in 24h" } {
  const cur = limitsNow(doc, now);
  const want = cleanLimits(raw);
  const at = new Date(now).toISOString();
  if (!isLooser(cur, want)) return { doc: { limits: want, pending: null, updatedAt: at }, applied: "now" };
  // Tighter parts apply now; the full set (with the looser parts) lands after the delay.
  const tight: Limits = { ...cur };
  for (const [k, , , , dir] of NUM) tight[k] = dir === "down" ? Math.min(cur[k], want[k]) : Math.max(cur[k], want[k]);
  tight.oneAlt = cur.oneAlt || want.oneAlt;
  return { doc: { limits: tight, pending: { limits: want, effectiveAt: new Date(now + LOOSEN_DELAY_MS).toISOString() }, updatedAt: at }, applied: "in 24h" };
}

/**
 * Share of the risk cap a trade gets at this R:R: 0 at rrFloor, 1 at minRR and above, linear between. A 1.98 against
 * a 2 costs a few percent of size, never the trade. Null R:R (no target) is handled by the gate, not here.
 */
export function rrScale(rr: number, G: Pick<Limits, "minRR" | "rrFloor">): number {
  if (rr >= G.minRR) return 1;
  const span = G.minRR - G.rrFloor;
  return span > 0 ? Math.max(0, (rr - G.rrFloor) / span) : 0;
}

/** The rules as plain sentences, for the page. */
export function rulesText(G: Limits): string[] {
  return [
    "A stop on the right side of the entry, and a target.",
    `Full size from an R:R of ${G.minRR}; under it the risk cap shrinks in step, to nothing at ${G.rrFloor}. Under ${G.rrFloor} is blocked.`,
    `Risk per trade: ${G.riskBreakout}% on Breakout, ${G.riskPropr}% on Propr for BTC, ETH and SOL. Other majors 0.7× that, other alts 0.5×. Halved once an account is down 4%, and the regime can lower it.`,
    `Open risk at most ${G.openRisk}% per account${G.oneAlt ? ", and one alt open at a time" : ""}.`,
    `Open risk in one direction at most ${G.sameSideRisk}% per account: longs fall together, and shorts squeeze together. A new trade is cut to what is left.`,
    `Day stop at −${G.dayLossPct}% or ${G.dayLosses} losses, week stop at −${G.weekLossPct}%, per account.`,
    G.cooldownMin > 0 ? `${G.cooldownMin} minutes with no new entry after a losing trade closes.` : "No cooldown after a loss.",
    `Every order comes from a written plan with a stop, and the plan loses at most ${G.planRiskPct}% of the account at its stop, fully filled.`,
    G.coinCooldownHours > 0
      ? `A stop-out locks that coin for ${G.coinCooldownHours} hours; a second stop-out in a day locks every new entry until the next daily reset.`
      : "No coin lock after a stop-out; a second stop-out in a day still locks every new entry until the next daily reset.",
    "Each firm's daily loss limit and floor must survive the stop, and size stays inside each firm's leverage and size caps.",
    "Propr leverage stays inside the regime's cap.",
    "No position that offsets one open on the other firm.",
  ];
}
