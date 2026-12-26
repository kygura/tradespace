import { Link } from 'react-router'
import { Badge } from './Badge'
import { STANCE_TEXT, type ThesisMarkInfo } from '../../lib/thesis'

/** A small mark beside a coin with an open thesis: its stance, a "!" when a claim broke; links to the thesis. */
export function ThesisMark({ mark }: { mark: ThesisMarkInfo | undefined }) {
  if (!mark) return null
  const label = `Open thesis: ${STANCE_TEXT[mark.stance].slice(2)}${mark.warn ? ', a claim is contradicted or a WRONG IF has triggered' : ''}`
  return (
    <Link to={mark.href} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()} aria-label={label} title={label} className="tap no-underline inline-flex">
      <Badge tone={mark.warn ? 'amber' : 'gray'}>
        <span aria-hidden="true">{STANCE_TEXT[mark.stance].slice(0, 1)}</span>
        thesis
        {mark.warn && <span aria-hidden="true">!</span>}
      </Badge>
    </Link>
  )
}
