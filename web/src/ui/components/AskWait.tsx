import type { AskView } from '../../lib/asks'
import { ASK_RUNNING } from '../../lib/asks'

/** The line shown while Claude works on something the desk asked. */
export function AskWait({ doing, className = '' }: { doing: string; className?: string }) {
  return (
    <p role="status" className={`m-0 text-sm text-text-secondary ${className}`}>
      {doing} {ASK_RUNNING}
    </p>
  )
}

/** The pull request an answer came with, when part of it was a change to the desk itself. */
export function AskPr({ ask }: { ask: Pick<AskView, 'pr'> | null | undefined }) {
  if (!ask?.pr) return null
  return (
    <p className="m-0 text-xs text-text-secondary">
      Claude also changed the desk’s own code for this:{' '}
      <a className="link-btn" href={ask.pr} target="_blank" rel="noopener noreferrer">
        see the change
      </a>
      .
    </p>
  )
}
