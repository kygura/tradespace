import { Link } from 'react-router'
import { Tag } from './Tag'
import { STANCE_TEXT, type ThesisMarkInfo } from '../../lib/thesis'

/** A small mark beside a coin with an open thesis: its stance, a "!" when a claim broke; links to the thesis. */
export function ThesisMark({ mark, small = false }: { mark: ThesisMarkInfo | undefined; /** The sign alone, where a row is tight. */ small?: boolean }) {
  if (!mark) return null
  const label = `Open thesis: ${STANCE_TEXT[mark.stance].slice(2)}${mark.warn ? ', a claim is contradicted or a “wrong if” has triggered' : ''}`
  return (
    <Link to={mark.href} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()} aria-label={label} title={label} className="tap no-underline inline-flex">
      <Tag tone={mark.warn ? 'amber' : 'gray'}>
        <span aria-hidden="true">{STANCE_TEXT[mark.stance].slice(0, 1)}</span>
        {!small && 'thesis'}
        {mark.warn && <span aria-hidden="true">!</span>}
      </Tag>
    </Link>
  )
}
