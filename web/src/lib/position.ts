// Where an open position stands, without dollars: a 0..1 place between stop and target and R so far. Plus the
// small sums the plan form and the cooldown notice need. Pure.
import type { Cooldown, Side } from './types'

const ok = (x: number | null | undefined): x is number => x != null && Number.isFinite(x)
const clamp01 = (x: number) => Math.max(0, Math.min(1, x))

/**
 * Where `price` sits between the stop (0) and the target (1), clamped. Works for both sides: for a short the stop is
 * above and the target below. Null when the stop and target are missing or not on opposite sides for this side.
 */
export function barPosition(side: Side, stop: number | null | undefined, target: number | null | undefined, price: number | null | undefined): number | null {
  if (!ok(stop) || !ok(target) || !ok(price)) return null
  const dir = side === 'short' ? -1 : 1
  if (dir * (target - stop) <= 0) return null
  return clamp01((price - stop) / (target - stop))
}

/** R so far: the move from entry in units of the entry-to-stop distance, positive when it's going his way. */
export function rSoFar(side: Side, entry: number | null | undefined, stop: number | null | undefined, price: number | null | undefined): number | null {
  if (!ok(entry) || !ok(stop) || !ok(price)) return null
  const dir = side === 'short' ? -1 : 1
  const risk = dir * (entry - stop)
  if (!(risk > 0)) return null
  return (dir * (price - entry)) / risk
}

/** The open result in dollars from the notional at entry. Shown only when he asks for it. */
export function openPnlUsd(side: Side, entry: number | null | undefined, sizeUsd: number | null | undefined, price: number | null | undefined): number | null {
  if (!ok(entry) || entry <= 0 || !ok(sizeUsd) || !ok(price)) return null
  return sizeUsd * (price / entry - 1) * (side === 'short' ? -1 : 1)
}

/** Time left until `until`, in whole minutes or hours and minutes: "3 h 20 min", "45 min", "1 min". Null once passed. */
export function timeLeft(until: string | null | undefined, now: number): string | null {
  const t = until ? Date.parse(until) : NaN
  if (!Number.isFinite(t) || t <= now) return null
  const mins = Math.max(1, Math.ceil((t - now) / 60_000))
  const h = Math.floor(mins / 60)
  const m = mins % 60
  if (!h) return `${m} min`
  return m ? `${h} h ${m} min` : `${h} h`
}

/** The lock on new entries for `pair` right now: all coins, this coin, or none. */
export function lockFor(cooldown: Cooldown | null | undefined, pair: string, now: number): { kind: 'day' | 'coin'; until: string } | null {
  if (!cooldown) return null
  if (cooldown.day && Date.parse(cooldown.day.until) > now) return { kind: 'day', until: cooldown.day.until }
  const p = pair.trim().toUpperCase()
  if (!p) return null
  const c = cooldown.coins.find((x) => x.pair.toUpperCase() === p && Date.parse(x.until) > now)
  return c ? { kind: 'coin', until: c.until } : null
}

/**
 * Scale a ladder's sizes so the stop loses `riskUsd` at full fill, keeping the rungs' proportions (equal when none
 * has a size yet). Null when the stop isn't on the losing side of every rung.
 */
export function sizeLadderToRisk(side: Side, rungs: { price: number; size: number | null }[], stop: number | null | undefined, riskUsd: number): number[] | null {
  if (!ok(stop) || !(riskUsd > 0) || !rungs.length) return null
  const dir = side === 'short' ? -1 : 1
  if (!rungs.every((r) => ok(r.price) && r.price > 0 && dir * (r.price - stop) > 0)) return null
  const given = rungs.map((r) => (ok(r.size) && r.size > 0 ? r.size : 0))
  const weights = given.some((w) => w > 0) ? given : rungs.map(() => 1)
  const lossPerUnit = rungs.reduce((t, r, i) => t + weights[i]! * Math.abs(r.price - stop), 0)
  if (!(lossPerUnit > 0)) return null
  const k = riskUsd / lossPerUnit
  return weights.map((w) => w * k)
}
