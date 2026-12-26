/** How much of something is used or reached. `label` says what; the caller prints the figure beside it. */
export function Meter({ value, max = 1, label, tone = 'ink', className = '' }: { value: number; max?: number; label: string; /** Green or red for a result, amber for risk, blue for progress. */ tone?: 'ink' | 'up' | 'down' | 'warn' | 'act'; className?: string }) {
  const share = max > 0 && Number.isFinite(value) ? Math.max(0, Math.min(1, value / max)) : 0
  const pct = Math.round(share * 100)
  return (
    <span role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-valuetext={`${pct}%`} className={`meter ${tone === 'ink' ? '' : `meter--${tone}`} ${className}`}>
      <i style={{ width: `${share * 100}%` }} />
    </span>
  )
}
