import type { ReactNode } from 'react'
import { Button } from './Button'

/** A line across a panel: something old (warn), something that failed, or plain news about what is under it. */
export function Notice({ tone = 'plain', children, action }: { tone?: 'plain' | 'warn' | 'failed'; children: ReactNode; action?: { label: string; onClick: () => void } }) {
  return (
    <div role={tone === 'failed' ? 'alert' : 'status'} className={`notice ${tone === 'plain' ? '' : `notice--${tone}`}`}>
      <span className="min-w-0 break-words">{children}</span>
      {action && (
        <Button className="flex-shrink-0" onClick={action.onClick}>
          {action.label}
        </Button>
      )}
    </div>
  )
}
