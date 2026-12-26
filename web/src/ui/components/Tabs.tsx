import { useId, useRef, type ReactNode } from 'react'

export interface Tab<T extends string> {
  id: T
  label: string
  count?: number
  /** Built only while its tab is up. */
  body: () => ReactNode
}

/** A tile's tabs and the one that is up. Left and right arrows move between them. */
export function Tabs<T extends string>({ label, tabs, value, onChange, end, fill = false }: { /** Beside the tabs, at the right. */ end?: ReactNode; /** The body stretches to the tile, for a chart. */ fill?: boolean; label: string; tabs: readonly Tab<T>[]; value: T; onChange: (t: T) => void }) {
  const id = useId()
  const list = useRef<HTMLDivElement>(null)
  const up = tabs.find((t) => t.id === value) ?? tabs[0]!
  const move = (step: number) => {
    const i = (tabs.indexOf(up) + step + tabs.length) % tabs.length
    onChange(tabs[i]!.id)
    ;(list.current?.children[i] as HTMLElement | undefined)?.focus()
  }
  return (
    <>
 <div className="tabs">
      <div ref={list} role="tablist" aria-label={label} className="contents" onKeyDown={(e) => (e.key === 'ArrowRight' ? move(1) : e.key === 'ArrowLeft' ? move(-1) : undefined)}>
        {tabs.map((t) => (
          <button key={t.id} id={`${id}-${t.id}`} type="button" role="tab" aria-selected={t === up} aria-controls={`${id}-body`} tabIndex={t === up ? 0 : -1} onClick={() => onChange(t.id)}>
            {t.label}
            {t.count != null && t.count > 0 && <span className="tab-count">{t.count}</span>}
          </button>
        ))}
      </div>
      {end && <span className="tabs-end">{end}</span>}
      </div>
      <div id={`${id}-body`} role="tabpanel" aria-labelledby={`${id}-${up.id}`} className={`min-h-0 flex-1 ${fill ? 'flex flex-col' : 'overflow-y-auto'}`}>
        {up.body()}
      </div>
    </>
  )
}
