import { useEffect, useState, type ReactNode } from 'react'

// Reveal — a figure that stays hidden until tapped, then hides itself again after `ms` (calm desk §1: no live dollar
// P&L without a user action). Local to the shell and the Accounts page.
export function Reveal({
  children,
  label,
  hint = 'Show',
  ms = 5_000,
  className = '',
}: {
  children: ReactNode
  /** What the figure is, for screen readers and the tooltip. */
  label: string
  /** The placeholder text while hidden. */
  hint?: string
  ms?: number
  className?: string
}) {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    if (!shown) return
    const t = setTimeout(() => setShown(false), ms)
    return () => clearTimeout(t)
  }, [shown, ms])
  return (
    <button
      type="button"
      className={`link-btn tabular text-left ${className}`}
      aria-pressed={shown}
      aria-label={shown ? undefined : `${label}: hidden. Tap to show for ${Math.round(ms / 1000)} seconds.`}
      title={shown ? `${label}. Hides again in a few seconds.` : `Tap to show ${label.toLowerCase()} for a few seconds.`}
      onClick={() => setShown((v) => !v)}
    >
      {shown ? children : hint}
    </button>
  )
}
