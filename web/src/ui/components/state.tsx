import { createContext, useContext, type ReactNode } from 'react'
import { Button } from './Button'
import { reasonText } from '../../lib/errors'
import { when } from '../../lib/num'
import { Notice } from './Notice'

// What a panel shows while it has nothing, something old, or a failure. Loading is still grey rows (never a spinner) and
// always ends in the data, an empty line or a failure in plain words. A failed re-read keeps the numbers and says how
// old they are.

/** Grey rows in the height of the rows to come. They wait 200 ms (index.css), so a quick answer never shows them.
 * `colSpan` draws them as rows of a table. */
export function SkeletonRows({ rows = 3, colSpan }: { rows?: number; colSpan?: number }) {
  const bars = Array.from({ length: rows }, (_, i) => (
    <div key={i} className="h-3 bg-elevated w-full skeleton-bar" style={{ width: `${55 - i * 8}%` }} />
  ))
  if (colSpan != null) {
    return (
      <>
        {bars.map((bar, i) => (
          <tr key={i} className="border-b border-border-subtle">
            <td className="px-2 py-2" colSpan={colSpan}>
              {bar}
            </td>
          </tr>
        ))}
      </>
    )
  }
  return <div aria-busy="true" className="flex flex-col px-[var(--panel-pad)]">{bars.map((bar, i) => <div key={i} className="h-[var(--row-h)] flex items-center">{bar}</div>)}</div>
}

/** Read, and nothing there. Says when something will be. */
export function EmptyBlock({
  label,
  action,
}: {
  label: string
  action?: { label: string; onClick: () => void }
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-8 px-3 text-center">
      <span className=" text-sm text-text-secondary">{label}</span>
      {action && (
        <Button tier="plain" onClick={action.onClick}>
          {action.label}
        </Button>
      )}
    </div>
  )
}

/** Nothing read and no way to read it. */
export function OfflineBlock({
  title = 'Can’t reach the desk',
  message = 'Nothing is lost. Try again whenever you like.',
  onRetry,
  compact = false,
}: {
  title?: string
  message?: string
  onRetry?: () => void
  /** Tight vertical padding, for a drawer or a strip rather than a page body. */
  compact?: boolean
}) {
  return (
    <div className={`flex flex-col items-center justify-center gap-2 px-3 text-center ${compact ? 'py-3' : 'py-8'}`}>
      <span className=" text-sm text-text-secondary">{title}</span>
      <span className="text-xs text-text-secondary">{message}</span>
      {onRetry && (
        <Button tier="plain" onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  )
}

/** The page already says at its top that nothing answers: its panels then stay quiet, without a message or button each. */
export const Quiet = createContext(false)

/** A read or a write that failed, in plain words, with one way to try again. With `since` there are still numbers under
 * it from an earlier read, so it warns and says their age. The words come through lib/errors.ts; anything technical that
 * slips past it is caught here. */
export function ErrorBlock({ message, onRetry, since }: { message: string; onRetry?: () => void; since?: number | null }) {
  const quiet = useContext(Quiet)
  if (quiet && since == null) return <EmptyBlock label="Not read yet." />
  const why = reasonText(message, 'Something went wrong. Try again in a minute.')
  return (
    <Notice tone={since == null ? 'failed' : 'warn'} action={onRetry && { label: 'Try again', onClick: onRetry }}>
      {since == null ? why : `These numbers are from ${when(new Date(since).toISOString())}. ${why}`}
    </Notice>
  )
}

/** The whole ladder: data (with a line above it when the last re-read failed), else loading, offline, failed or empty. */
export interface AsyncBodyProps<T> {
  loading: boolean
  data: T | null | undefined
  error: string | null
  offline?: boolean | string | null
  /** EmptyBlock shown for loaded data that `isEmpty` accepts (default: an empty array). */
  empty?: { label: string; action?: { label: string; onClick: () => void } }
  isEmpty?: (data: T) => boolean
  /** Skeleton bars while loading; `colSpan` renders them as table rows. */
  rows?: number
  colSpan?: number
  /** Replaces the skeleton for first-load layouts SkeletonRows alone cannot draw (a table, a caption). */
  skeleton?: ReactNode
  /** Overrides the OfflineBlock text when `offline` is a boolean. */
  offlineMessage?: string
  offlineTitle?: string
  /** Replaces the OfflineBlock (e.g. the engine's own copy); receives the reason when `offline` is a string. */
  renderOffline?: (reason: string | undefined) => ReactNode
  onRetry?: () => void
  /** false: a failed refetch over kept data renders nothing (the caller shows it elsewhere). */
  staleError?: boolean
  children: (data: T) => ReactNode
}

export function AsyncBody<T>({
  loading,
  data,
  error,
  offline,
  empty,
  isEmpty,
  rows,
  colSpan,
  skeleton,
  offlineMessage,
  offlineTitle,
  renderOffline,
  onRetry,
  staleError = true,
  children,
}: AsyncBodyProps<T>) {
  const offlineText = typeof offline === 'string' && offline ? offline : offlineMessage
  if (data != null) {
    const stale = staleError ? (error ?? (typeof offline === 'string' ? offline : offline ? (offlineMessage ?? 'Can’t reach the desk. Showing the last read.') : null)) : null
    const none = empty && (isEmpty ? isEmpty(data) : Array.isArray(data) && data.length === 0)
    return (
      <>
        {stale && <ErrorBlock message={stale} onRetry={onRetry} />}
        {none ? <EmptyBlock label={empty.label} action={empty.action} /> : children(data)}
      </>
    )
  }
  if (loading) return <>{skeleton ?? <SkeletonRows rows={rows} colSpan={colSpan} />}</>
  if (offline) return renderOffline ? <>{renderOffline(offlineText)}</> : <OfflineBlock title={offlineTitle} message={offlineText} onRetry={onRetry} />
  if (error) return <ErrorBlock message={error} onRetry={onRetry} />
  return empty ? <EmptyBlock label={empty.label} action={empty.action} /> : null
}
