/** A small line of closes with no axis, green or red by where it ended against where it began. The figures are beside it. */
export function Spark({ values, width = 92, height = 24, label }: { values: readonly number[]; width?: number; height?: number; label: string }) {
  if (values.length < 2) return null
  const min = Math.min(...values)
  const span = Math.max(...values) - min || 1
  const at = values.map((v, i) => `${((i / (values.length - 1)) * width).toFixed(1)},${(height - 2 - ((v - min) / span) * (height - 4)).toFixed(1)}`)
  const up = values[values.length - 1]! >= values[0]!
  return (
    <svg className={`block ${up ? 'stroke-green' : 'stroke-red'}`} width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}>
      <polyline points={at.join(' ')} fill="none" strokeWidth="1.5" strokeLinejoin="round" />
    </svg>
  )
}
