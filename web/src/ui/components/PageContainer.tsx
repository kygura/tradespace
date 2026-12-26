// Ported from hypertrade (src/ui/components/PageContainer.tsx).
import { useEffect, type ReactNode } from 'react'

const APP = 'Tradespace'

/** The browser tab's title: "Today · Tradespace". */
export function usePageTitle(title: string | undefined) {
  useEffect(() => {
    document.title = title ? `${title} · ${APP}` : APP
  }, [title])
}

/** The shared page: the full width of the window, and the page's one h1. `quiet` keeps the h1 for screen readers where
 * the menu already names the page. A stand-in shown while a page loads takes the same title. */
export function PageContainer({ children, title, quiet = false, className = '' }: { children: ReactNode; title: string; quiet?: boolean; className?: string }) {
  usePageTitle(title)
  return (
    <div className={`page ${className}`.trim()}>
      <h1 className={quiet ? 'sr-only' : 'page-title'}>{title}</h1>
      {children}
    </div>
  )
}
