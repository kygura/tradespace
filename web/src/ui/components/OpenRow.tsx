import { useId, useState, type ReactNode } from 'react'

/** A row that opens in place: what it is and at most two figures, then the rest with its buttons under it. */
export function OpenRow({ head, figures = [], children, defaultOpen = false }: { head: ReactNode; figures?: readonly ReactNode[]; children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen)
  const id = useId()
  return (
    <div className="open-row">
      <button type="button" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen((o) => !o)}>
        <span className="flex-1 min-w-0 flex flex-wrap items-center gap-x-2 gap-y-1">{head}</span>
        {figures.slice(0, 2).map((f, i) => (
          <span key={i} className="text-right">
            {f}
          </span>
        ))}
      </button>
      {open && (
        <div id={id} className="open-row-body">
          {children}
        </div>
      )}
    </div>
  )
}
