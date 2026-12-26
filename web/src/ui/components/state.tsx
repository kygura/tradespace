import type { ReactNode } from 'react'
import { Button } from './Button'
import { StatusDot } from './Badge'
import { reasonText } from '../../lib/errors'
import { fmtUtcStamp } from '../../lib/num'

// Ported from hypertrade (src/ui/components/state.tsx). Calm desk (docs/calm-desk-spec.md §4, §5): skeletons are still
// bars that fade in once (no pulse), and the empty, offline and error states read calmly.
// State vocabulary — docs/design/README.md §6. Named patterns referenced by name from
// every API-backed surface (see §13 state → view matrix). Loading is
// SkeletonRows only and must resolve to data, EmptyBlock, or ErrorBlock —
// never stay pending forever. No spinners anywhere.

// SkeletonRows (first load) — still gray bars of decreasing width that fade in once. Pass
// `colSpan` to render as <tr>/<td> rows inside a <table> body; omit it for a
// block panel and it renders plain divs instead.
export function SkeletonRows({ rows = 3, colSpan }: { rows?: number; colSpan?: number }) {
  const bars = Array.from({ length: rows }, (_, i) => (
    <div key={i} className="h-3 bg-elevated skeleton-bar" style={{ width: `${55 - i * 8}%` }} />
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
  return <div className="space-y-2 p-2">{bars}</div>
}

// EmptyBlock (loaded, zero items) — centered 11px text-secondary, printed as written so a sentence stays a sentence
// line, optional single ghost action beneath.
export function EmptyBlock({
  label,
  action,
}: {
  label: string
  action?: { label: string; onClick: () => void }
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-8 px-3 text-center">
      <span className="state-title text-sm tracking-[var(--label-tracking)] font-[number:var(--label-weight)] text-text-secondary">{label}</span>
      {action && (
        <Button tier="ghost" onClick={action.onClick}>
          {action.label}
        </Button>
      )}
    </div>
  )
}

// OfflineBlock (API unreachable, no cached data). Never a spinner.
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
      <StatusDot status="unknown" />
      <span className="state-title text-sm [text-transform:var(--label-case)] tracking-[var(--label-tracking)] font-[number:var(--label-weight)] text-text-secondary">{title}</span>
      <span className="text-xs text-text-secondary">{message}</span>
      {onRetry && (
        <Button tier="ghost" onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  )
}

// ErrorBlock (request failed with a message) — what happened in plain words, in the soft down tint; one quiet retry
// beside it. The words come through lib/errors.ts; anything technical that slips past it is caught here.
export function ErrorBlock({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2 text-md text-red-text bg-red-bg"
    >
      <span className="text-left min-w-0 break-words">{reasonText(message, 'Something went wrong. Try again in a minute.')}</span>
      {onRetry && (
        <Button tier="ghost" onClick={onRetry} className="flex-shrink-0">
          Try again
        </Button>
      )}
    </div>
  )
}

// AsyncBody — the §6 ladder as one component. With data, children(data) renders (or the
// EmptyBlock when `empty` is given and the data is empty) and a failed refetch adds an
// ErrorBlock above it instead of dropping the data; without data it is
// SkeletonRows while loading, then OfflineBlock, then ErrorBlock, else the EmptyBlock
// (or nothing when no `empty` is given).
// `offline` takes useApi's boolean or usePoll's reason string (used as the message).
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

function ageHours(generatedAt: string): number {
  return (Date.now() - new Date(generatedAt).getTime()) / 3_600_000
}

/** Amber strip with minute/second copy (StaleBanner is hour-based, so the same look with free words). */
export function StaleStrip({ children }: { children: ReactNode }) {
  return <div className="px-3 py-1.5 text-xs uppercase tracking-wider text-amber bg-amber-bg border-b border-border-subtle">{children}</div>
}

// StaleBanner (NEW, §6) — full-width strip at panel top, shown when routine
// data age exceeds `thresholdHours`. Content below is NOT dimmed.
export function StaleBanner({
  generatedAt,
  thresholdHours,
  noun,
}: {
  generatedAt: string
  thresholdHours: number
  noun: string
}) {
  if (ageHours(generatedAt) <= thresholdHours) return null
  const hours = Math.floor(ageHours(generatedAt))
  return (
    <StaleStrip>
      {noun} {hours}h old — generated {fmtUtcStamp(generatedAt)}
    </StaleStrip>
  )
}

// AgeStamp (NEW, §6) — companion pattern: routine-backed panel headers carry
// a right-aligned `GEN 4H AGO`, quiet gray under threshold, amber over it.
export function AgeStamp({ generatedAt, thresholdHours }: { generatedAt: string; thresholdHours: number }) {
  const hours = ageHours(generatedAt)
  const stale = hours > thresholdHours
  const full = fmtUtcStamp(generatedAt)
  return (
    <span
      className={`text-xs tabular ${stale ? 'text-amber' : 'text-text-secondary'}`}
      title={full}
    >
      GEN {Math.floor(hours)}H AGO
    </span>
  )
}
