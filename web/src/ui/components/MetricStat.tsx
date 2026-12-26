// Ported from hypertrade (src/ui/components/MetricStat.tsx).
// MetricStat — docs/design/README.md §10.2/§11. One metrics-strip cell: label / value /
// signed delta with z30 eyebrow (amber when |z| >= 2 — an unusual reading).
import type { ReactNode } from 'react'

export function MetricStat({
  label,
  value,
  delta,
  deltaPositive,
  z30,
}: {
  label: string
  value: ReactNode
  delta?: string | null
  deltaPositive?: boolean | null
  z30?: number | null
}) {
  const showZ = z30 != null && Math.abs(z30) >= 1
  const zWarn = z30 != null && Math.abs(z30) >= 2

  return (
    <div className="metric flex flex-col gap-0.5 px-[var(--panel-pad)] py-2 min-w-0">
      <span className="label">{label}</span>
      <span className="text-base font-semibold tabular text-text-primary min-w-0 break-words">{value}</span>
      {delta != null && (
        <span
          className={`text-xs tabular ${
            deltaPositive == null ? 'text-text-secondary' : deltaPositive ? 'text-green-text' : 'text-red-text'
          }`}
        >
          {delta}
          {showZ && <span className={zWarn ? 'text-amber' : 'text-text-secondary'}> z{z30!.toFixed(1)}</span>}
        </span>
      )}
    </div>
  )
}
