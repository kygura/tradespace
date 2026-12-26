import { useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useHelpSlot } from './Panel'
import { Sheet } from './Sheet'

/** One term of a reading guide: the label as printed on screen, and what it means. */
export type Term = readonly [term: string, meaning: ReactNode]

/**
 * How to read a panel, behind a small help button beside the panel's title (or where it stands, when there is no title).
 * `children` says what the panel shows; `terms` what its labels mean. Facts only: what a number measures, its unit, what
 * high or low means. Never a verdict or an instruction to trade.
 */
export function HowToRead({ children, terms = [], className = '', inline = false, icon = false }: { /** Where it stands, but as the small “?”. */ icon?: boolean; children: ReactNode; terms?: readonly Term[]; className?: string; /** Stays where it stands, for a second guide in the same panel. */ inline?: boolean }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const header = useHelpSlot()
  const slot = inline ? null : header
  const help = (
    <>
      <button
        ref={button}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={slot || icon ? 'How to read this' : undefined}
        onClick={() => setOpen(true)}
        className={slot || icon ? 'help-btn' : 'link-btn'}
      >
        {slot || icon ? <span aria-hidden="true">?</span> : 'How to read this'}
      </button>
      <Sheet open={open} onClose={() => setOpen(false)} anchor={button} label="How to read this" width={440}>
        <div className="p-4 flex flex-col gap-3 text-sm text-text-muted">
          <div className="flex items-center justify-between gap-3">
            <h2 className="m-0 text-base font-semibold text-text-primary">How to read this</h2>
            <button type="button" className="link-btn" onClick={() => setOpen(false)}>
              Close
            </button>
          </div>
          <p className="m-0">{children}</p>
          {terms.length > 0 && (
            <dl className="m-0 flex flex-col gap-2">
              {terms.map(([term, meaning]) => (
                <div key={term}>
                  <dt className="font-medium text-text-primary">{term}</dt>
                  <dd className="m-0">{meaning}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      </Sheet>
    </>
  )
  return slot ? createPortal(help, slot) : <div className={className}>{help}</div>
}
