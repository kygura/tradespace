import { createContext, useContext, useMemo, useState, type ReactNode } from 'react'

// Panel: a surface with a title. The panel owns its padding; what is inside never adds a card of its own.

/** Where a panel's header keeps its help button: HowToRead, wherever it is in the panel, puts the button there. */
const HelpSlot = createContext<{ slot: HTMLElement | null; setSlot: (el: HTMLElement | null) => void } | null>(null)
export const useHelpSlot = () => useContext(HelpSlot)?.slot ?? null

export function Panel({ children, className = '', id, open, label }: { children: ReactNode; className?: string; id?: string; /** For a tile that covers the page on a phone: whether it does now. */ open?: boolean; label?: string }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  const help = useMemo(() => ({ slot, setSlot }), [slot])
  return (
    <HelpSlot.Provider value={help}>
      <div id={id} className={`panel ${className}`} data-open={open || undefined} role={open ? 'dialog' : label ? 'region' : undefined} aria-modal={open || undefined} aria-label={label}>
        {children}
      </div>
    </HelpSlot.Provider>
  )
}

export function PanelHeader({ title, children, className = '' }: { title: string; children?: ReactNode; className?: string }) {
  const help = useContext(HelpSlot)
  return (
    <div className={`panel-header ${className}`}>
      <span className="flex items-center gap-1 min-w-0">
        <h2 className="panel-title">{title}</h2>
        <span ref={help?.setSlot} className="inline-flex" />
      </span>
      {children && <div className="panel-aside">{children}</div>}
    </div>
  )
}

export function PanelBody({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`panel-body ${className}`}>{children}</div>
}

/** A panel that folds: the header is the native disclosure's summary. */
export function FoldPanel({ title, children, defaultOpen = false, aside }: { title: string; children: ReactNode; defaultOpen?: boolean; aside?: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  const help = useMemo(() => ({ slot, setSlot }), [slot])
  return (
    <HelpSlot.Provider value={help}>
      <details className="panel" open={defaultOpen || undefined}>
        <summary className="panel-header">
          <span className="flex items-center gap-2 min-w-0">
            <h2 className="panel-title">
              {title} <span aria-hidden="true" className="fold-mark text-text-secondary" />
            </h2>
            <span ref={setSlot} className="inline-flex" />
          </span>
          {aside && <div className="panel-aside">{aside}</div>}
        </summary>
        {children}
      </details>
    </HelpSlot.Provider>
  )
}
