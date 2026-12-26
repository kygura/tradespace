import type { ReactNode } from 'react'

// Tag: a word or two about a thing's state. Colour only for direction (green, red) and warning (amber); everything else
// is grey. The word always says it, never the colour alone.

export type Tone = 'green' | 'red' | 'amber' | 'gray'

const TONE: Record<Tone, string> = { green: 'tag--up', red: 'tag--down', amber: 'tag--warn', gray: '' }

export function Tag({ tone = 'gray', children, className = '' }: { tone?: Tone; children: ReactNode; className?: string }) {
  return <span className={`tag ${TONE[tone]} ${className}`}>{children}</span>
}

export type DotStatus = 'ok' | 'degraded' | 'down' | 'unknown'

const DOT: Record<DotStatus, string> = {
  ok: 'bg-green',
  degraded: 'bg-amber',
  down: 'bg-red',
  unknown: 'border border-text-secondary',
}

/** A dot for a connection's state. Always with words beside it. */
export function StatusDot({ status, className = '' }: { status: DotStatus; className?: string }) {
  return <span aria-hidden="true" className={`inline-block w-2 h-2 rounded-full flex-shrink-0 ${DOT[status]} ${className}`} />
}
