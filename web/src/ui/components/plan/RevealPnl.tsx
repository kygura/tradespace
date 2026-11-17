// Dollar P&L on request only: a tap, a key or a hover shows it, and it hides again after a few seconds.
import { useEffect, useRef, useState } from 'react'
import { usdSigned } from '../../../lib/num'

const SHOW_MS = 5000

export function RevealPnl({ usd, label = 'Show $' }: { usd: number | null; label?: string }) {
  const [shown, setShown] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), [])
  if (usd == null) return null
  const reveal = () => {
    setShown(true)
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => setShown(false), SHOW_MS)
  }
  return (
    <span className="inline-flex items-baseline gap-2 text-sm tabular">
      <button type="button" className="link-btn" onClick={reveal} onMouseEnter={reveal} onFocus={reveal} aria-expanded={shown}>
        {label}
      </button>
      <span aria-live="polite" className="text-text-primary" style={{ opacity: shown ? 1 : 0, transition: 'opacity 400ms ease' }}>
        {shown ? `${usdSigned(usd)} open` : ''}
      </span>
    </span>
  )
}
