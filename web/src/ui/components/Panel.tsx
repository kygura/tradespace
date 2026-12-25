// Ported from hypertrade (src/ui/components/Panel.tsx).
import type { ReactNode } from 'react'

// Panel — docs/design/README.md §11. Thin typed wrappers over .panel/.panel-header/
// .panel-title/.panel-body (src/ui/index.css). Verbatim port from Hyperion.

export function Panel({
  children,
  className = '',
  id,
}: {
  children: ReactNode
  className?: string
  id?: string
}) {
  return (
    <div id={id} className={`panel ${className}`}>
      {children}
    </div>
  )
}

export function PanelHeader({
  title,
  children,
  className = '',
}: {
  title: string
  children?: ReactNode
  className?: string
}) {
  return (
    <div className={`panel-header ${className}`}>
      <h2 className="panel-title">{title}</h2>
      {children && <div className="panel-aside">{children}</div>}
    </div>
  )
}

export function PanelBody({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`panel-body ${className}`}>{children}</div>
}

/** A panel that folds: the header is the native disclosure's summary (tradespace addition). */
export function FoldPanel({ title, children, defaultOpen = false, aside }: { title: string; children: ReactNode; defaultOpen?: boolean; aside?: ReactNode }) {
  return (
    <details className="panel" open={defaultOpen || undefined}>
      <summary className="panel-header">
        <h2 className="panel-title">
          {title} <span aria-hidden="true" className="fold-mark text-text-secondary" />
        </h2>
        {aside && <div className="panel-aside">{aside}</div>}
      </summary>
      {children}
    </details>
  )
}
