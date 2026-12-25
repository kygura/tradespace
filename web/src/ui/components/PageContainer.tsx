// Ported from hypertrade (src/ui/components/PageContainer.tsx).
import { useEffect, type ReactNode } from 'react'

const APP = 'Tradespace'

/** The browser tab's title: "Today · Tradespace". */
export function usePageTitle(title: string | undefined) {
  useEffect(() => {
    document.title = title ? `${title} · ${APP}` : APP
  }, [title])
}

// PageContainer — the shared page wrapper: max width 1760, shell gutter, and the page's one h1. A stand-in shown while a
// page loads takes the same title, so the heading doesn't move when the page arrives.
export function PageContainer({ children, title, className = '' }: { children: ReactNode; title: string; className?: string }) {
  usePageTitle(title)
  return (
    <div className={`max-w-[1760px] mx-auto px-[var(--gutter)] ${className}`.trim()}>
      <h1 className="page-title">{title}</h1>
      {children}
    </div>
  )
}
