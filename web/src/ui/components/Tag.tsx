import type { ReactNode } from 'react'

// Tag: a word or two about a thing's state. Colour only for direction (green, red) and warning (amber); everything else
// is grey. The word always says it, never the colour alone.

export type Tone = 'green' | 'red' | 'amber' | 'gray'

const TONE: Record<Tone, string> = { green: 'tag--up', red: 'tag--down', amber: 'tag--warn', gray: '' }

export function Tag({ tone = 'gray', children, className = '' }: { tone?: Tone; children: ReactNode; className?: string }) {
  return <span className={`tag ${TONE[tone]} ${className}`}>{children}</span>
}
