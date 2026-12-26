import { useEffect, useId, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { THEMES, useTheme } from '../themes/registry'

// AppMenu — the top bar's overflow: theme choice and sign out. Replaces the
// segmented theme toggle, which took a third of the bar for a setting changed
// once. Closes on outside click, Escape, or after a choice.

export function AppMenu({ passwordRequired, onSignOut }: { passwordRequired: boolean; onSignOut: () => void }) {
  const [open, setOpen] = useState(false)
  const [theme, setTheme] = useTheme()
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const id = useId()
  const navigate = useNavigate()

  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false)
        button.current?.focus()
      }
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const item =
    'app-menu-item w-full flex items-center gap-2 px-3 h-[var(--control-md)] text-left text-xs rounded-control hover:bg-hover focus-visible:bg-hover outline-none'

  return (
    <div ref={root} className="relative flex-shrink-0">
      <button
        ref={button}
        type="button"
        aria-label="Menu"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((o) => !o)}
        className={`app-menu-button inline-flex items-center justify-center w-[var(--control-md)] h-[var(--control-md)] rounded-control border border-border text-text-secondary hover:text-text-primary hover:bg-hover transition-colors duration-300 ${
          open ? 'bg-hover text-text-primary' : ''
        }`}
      >
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden fill="currentColor">
          <rect x="1" y="3" width="12" height="1.4" />
          <rect x="1" y="6.3" width="12" height="1.4" />
          <rect x="1" y="9.6" width="12" height="1.4" />
        </svg>
      </button>

      {open && (
        <div
          id={id}
          role="menu"
          aria-label="Menu"
          className="app-menu absolute right-0 top-[calc(100%+6px)] z-50 min-w-[200px] p-1 bg-elevated border border-border rounded-panel shadow-[var(--shadow-overlay)]"
        >
          <div className="px-3 pt-1.5 pb-1 text-2xs text-text-secondary font-control [text-transform:var(--control-case)] tracking-[var(--control-tracking)]">Theme</div>
          {THEMES.map((t) => {
            const on = t.id === theme
            return (
              <button
                key={t.id}
                type="button"
                role="menuitemradio"
                aria-checked={on}
                onClick={() => {
                  setTheme(t.id)
                  setOpen(false)
                }}
                className={`${item} ${on ? 'text-text-primary' : 'text-text-secondary'}`}
              >
                <span aria-hidden className={`inline-block w-1.5 h-1.5 flex-shrink-0 ${on ? 'bg-accent' : 'bg-transparent'}`} />
                <span className="font-control [text-transform:var(--control-case)] tracking-[var(--control-tracking)] font-[number:var(--control-weight)]">{t.label}</span>
              </button>
            )
          })}
          {passwordRequired && (
            <>
              <div role="separator" className="my-1 border-t border-border-subtle" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false)
                  navigate('/exchange-keys')
                }}
                className={`${item} text-text-secondary hover:text-text-primary`}
              >
                <span aria-hidden className="inline-block w-1.5 h-1.5 flex-shrink-0" />
                <span className="font-control [text-transform:var(--control-case)] tracking-[var(--control-tracking)] font-[number:var(--control-weight)]">Exchange keys</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false)
                  navigate('/keys')
                }}
                className={`${item} text-text-secondary hover:text-text-primary`}
              >
                <span aria-hidden className="inline-block w-1.5 h-1.5 flex-shrink-0" />
                <span className="font-control [text-transform:var(--control-case)] tracking-[var(--control-tracking)] font-[number:var(--control-weight)]">Agent keys</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false)
                  onSignOut()
                }}
                className={`${item} text-text-secondary hover:text-text-primary`}
              >
                <span aria-hidden className="inline-block w-1.5 h-1.5 flex-shrink-0" />
                <span className="font-control [text-transform:var(--control-case)] tracking-[var(--control-tracking)] font-[number:var(--control-weight)]">Sign out</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}
