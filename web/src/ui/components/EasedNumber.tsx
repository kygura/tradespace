import { EASE_MS, useEased } from '../../lib/ease'
import { px } from '../../lib/num'

// EasedNumber — a price (or any number) that eases into its new value instead of jumping (calm desk §1, §4). No
// colour flash, no digit roll: the figure glides over EASE_MS and then sits still. Snaps under reduced motion.
export function EasedNumber({
  value,
  format = px,
  ms = EASE_MS,
  className = '',
}: {
  value: number | null | undefined
  format?: (n: number | null | undefined) => string
  ms?: number
  className?: string
}) {
  const known = value != null && Number.isFinite(value)
  const shown = useEased(known ? value : NaN, ms)
  return <span className={`tabular ${className}`}>{format(known ? shown : value)}</span>
}
