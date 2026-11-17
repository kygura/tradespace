import type { ReactNode } from 'react'
import { Button } from '../Button'
import { EmptyBlock, ErrorBlock, SkeletonRows } from '../state'
import { HowToRead, type Term } from '../HowToRead'
import { ago, when } from '../../../lib/num'
import { modelName } from '../../../lib/research'
import type { Research, ResearchKind } from './useResearch'

// The parts the desk note and the weekly review share: what to show before there's anything to read, the review's
// button and the quiet status line, the "written by" line, and the reading guide's fixed sentence.

/** The sentence every research panel's reading guide carries. */
export const RESEARCH_CAVEAT = 'It is written by Claude and may be wrong: check the sources and your own numbers. It never places, changes or cancels anything.'

/**
 * Renders `children` once the research has been read and is on; otherwise the calm state that applies. `null`
 * children means "loaded, but nothing written yet".
 */
export function ResearchGate({ r, empty, children }: { r: Research; empty: string; children: ReactNode | null }) {
  if (r.avail === 'loading') return <SkeletonRows rows={4} />
  if (r.avail === 'unavailable') return <EmptyBlock label="Research isn’t available on this server yet. The rest of the desk works without it." />
  if (r.avail === 'error' && !r.feed) return <ErrorBlock message={r.error ?? 'Couldn’t read the research.'} onRetry={() => void r.reload()} />
  if (r.feed && !r.feed.enabled) return <EmptyBlock label="Research is off: ANTHROPIC_API_KEY isn’t set on the server. The rest of the desk works without it." />
  return (
    <>
      {r.error && r.avail === 'ok' && <ErrorBlock message={`Showing the last read. ${r.error}`} onRetry={() => void r.reload()} />}
      {children ?? <EmptyBlock label={empty} />}
    </>
  )
}

const REVIEW_BUTTON = 'Run the review'

const WORDS: Record<ResearchKind, { writing: string; elsewhere: string }> = {
  note: {
    writing: 'Writing the note… this takes a minute or two.',
    elsewhere: 'Today’s note is being written. It shows here when it’s done.',
  },
  review: {
    writing: 'Running the review… this takes a minute or two.',
    elsewhere: 'A review is being written by another run. It shows here when it’s done.',
  },
}

/** The review's quiet button in the panel header. Off while research is unavailable or a run is going. The daily note
 *  has none: it arrives on its schedule only. */
export function GenerateButton({ r, kind }: { r: Research; kind: 'review' }) {
  const can = r.avail === 'ok' && !!r.feed?.enabled
  if (!can) return null
  return (
    <Button tier="ghost" onClick={() => void r.generate(kind)} disabled={r.busy[kind]}>
      {REVIEW_BUTTON}
    </Button>
  )
}

/** The status line under the header: writing, written elsewhere, or why the last ask didn't write. */
export function GenerateStatus({ r, kind }: { r: Research; kind: ResearchKind }) {
  const w = WORDS[kind]
  const elsewhere = !r.busy[kind] && !!r.feed?.running?.[kind]
  const text = r.busy[kind] ? w.writing : r.message[kind] ?? (elsewhere ? w.elsewhere : null)
  if (!text) return null
  return (
    <div role="status" aria-live="polite" className="flex flex-wrap items-center gap-2 px-[var(--panel-pad)] py-2 text-sm text-text-secondary border-b border-border-subtle">
      <span>{text}</span>
      {elsewhere && !r.message[kind] && (
        <button type="button" className="link-btn" onClick={() => void r.reload()}>
          Check again
        </button>
      )}
    </div>
  )
}

/** "Written Nov 17, 08:05 (2 h ago) by claude-opus-5-5." */
export function WrittenBy({ created, model }: { created: string; model: string }) {
  return (
    <p className="m-0 text-xs text-text-secondary">
      Written {when(created)} ({ago(created)}) by {modelName(model)}.
    </p>
  )
}

export function ResearchGuide({ children, terms }: { children: ReactNode; terms?: readonly Term[] }) {
  return (
    <HowToRead className="px-[var(--panel-pad)] py-2 border-t border-border" terms={terms}>
      {children} {RESEARCH_CAVEAT}
    </HowToRead>
  )
}
