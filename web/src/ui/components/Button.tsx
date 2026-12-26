import { forwardRef, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { usePress, type PressWork } from '../../lib/press'

// Button: primary is the one thing a view is for, so there is one per view. plain is everything else, quiet is a plain
// word among text, danger deletes or stops something and names it.
export type ButtonTier = 'primary' | 'plain' | 'quiet' | 'danger'

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  tier?: ButtonTier
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ tier = 'plain', className = '', type = 'button', ...props }, ref) {
  return <button ref={ref} type={type} className={`btn btn--${tier} ${className}`} {...props} />
})

export interface PressButtonProps {
  tier?: ButtonTier
  /** What it says while the server hasn't answered: "Placing…". */
  waiting: string
  /** Does the work of one press; a returned string is said beside the button. */
  onPress: PressWork
  /** Reads again what the press would change, when no answer has come after ten seconds. */
  recheck?: () => unknown
  /** What a failure means, before its reason: "Not placed". */
  failed?: string
  disabled?: boolean
  children: ReactNode
  /** Asks once, in place, before doing it: the sentence, and what the button that goes ahead says. */
  confirm?: { ask: string; go: string; keep?: string }
  'aria-label'?: string
}

/** A button that always answers: it locks and says it is waiting, then what came of it. See lib/press.ts. */
export function PressButton({ tier = 'plain', waiting, onPress, recheck, failed, disabled, children, confirm, 'aria-label': ariaLabel }: PressButtonProps) {
  const press = usePress()
  const [asking, setAsking] = useState(false)
  const box = useRef<HTMLSpanElement>(null)
  const { phase, message } = press.state
  const go = () => {
    void press.run(onPress, { recheck, failed }).then(() => setAsking(false))
  }
  const label = press.locked ? <span className="busy-label">{waiting}</span> : null
  // Put the keyboard back on the button that asked.
  const keep = () => {
    setAsking(false)
    requestAnimationFrame(() => box.current?.querySelector('button')?.focus())
  }
  return (
    <span ref={box} className="inline-flex flex-wrap items-center gap-2 min-w-0">
      {asking ? (
        <span role="group" aria-label={confirm!.ask} onKeyDown={(e) => e.key === 'Escape' && !press.locked && keep()} className="inline-flex flex-wrap items-center gap-2 min-w-0">
          <span className="text-text-muted">{confirm!.ask}</span>
          <Button tier={tier} disabled={press.locked} onClick={go}>
            {label ?? confirm!.go}
          </Button>
          <Button autoFocus disabled={press.locked} onClick={keep}>
            {confirm?.keep ?? 'Keep it'}
          </Button>
        </span>
      ) : (
        <Button tier={tier} disabled={disabled || press.locked} aria-label={ariaLabel} onClick={confirm ? () => setAsking(true) : go}>
          {label ?? children}
        </Button>
      )}
      <span role="status" className={phase === 'failed' ? 'text-red-text' : 'text-text-muted'}>
        {message}
      </span>
    </span>
  )
}
