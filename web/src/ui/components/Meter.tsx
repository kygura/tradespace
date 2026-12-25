/** How much of something is used or reached. `label` says what; the caller prints the figure beside it. */
export function Meter({ value, max = 1, label, warn = false, className = '' }: { value: number; max?: number; label: string; warn?: boolean; className?: string }) {
  const share = max > 0 && Number.isFinite(value) ? Math.max(0, Math.min(1, value / max)) : 0
  const pct = Math.round(share * 100)
  return (
    <span role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-valuetext={`${pct}%`} className={`meter ${warn ? 'meter--warn' : ''} ${className}`}>
      <i style={{ width: `${share * 100}%` }} />
    </span>
  )
}
