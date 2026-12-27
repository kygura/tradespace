import type { ReactNode } from 'react'
import { Button } from '../Button'
import { EmptyBlock, ErrorBlock, SkeletonRows } from '../state'
import { HowToRead, type Term } from '../HowToRead'
import { ago, when } from '../../../lib/num'
import { modelName } from '../../../lib/research'
import { ASK_RUNNING } from '../../../lib/asks'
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
  if (r.feed && !r.feed.enabled) return <EmptyBlock label="Research is switched off. The rest of the desk works without it." />
  return (
    <>
      {r.error && r.avail === 'ok' && <ErrorBlock since={r.readAt} message={r.error} onRetry={() => void r.reload()} />}
      {children ?? <EmptyBlock label={empty} />}
    </>
  )
}

const REVIEW_BUTTON = 'Run the review'

const WORDS: Record<ResearchKind, { writing: string; failed: string }> = {
  note: {
    writing: 'Claude is writing today’s note.',
    failed: 'The last note wasn’t written.',
  },
  review: {
    writing: 'Claude is writing the review.',
    failed: 'The last review wasn’t written.',
  },
}

/** The review's quiet button in the panel header. Off while research is unavailable or a run is going. The daily note
 *  has none: it arrives on its schedule only. */
export function GenerateButton({ r, kind }: { r: Research; kind: 'review' }) {
  const can = r.avail === 'ok' && !!r.feed?.enabled
  if (!can) return null
  return (
    <Button tier="plain" onClick={() => void r.generate(kind)} disabled={r.busy[kind] || !!r.feed?.running?.[kind]}>
      {REVIEW_BUTTON}
    </Button>
  )
}

/** The status line under the header: writing, or why the last one wasn't written. */
export function GenerateStatus({ r, kind }: { r: Research; kind: ResearchKind }) {
  const w = WORDS[kind]
  const running = r.busy[kind] || !!r.feed?.running?.[kind]
  const ask = r.feed?.asks?.[kind]
  // A failed run stops mattering once a later one was written.
  const written = r.feed?.[kind]?.created ?? ''
  const failed = ask?.state === 'failed' && ask.createdAt > written ? `${w.failed} ${ask.error ?? ''}`.trim() : null
  const text = running ? `${w.writing} ${ask?.state === 'running' ? ASK_RUNNING : 'It shows here when it’s done.'}` : r.message[kind] ?? failed
  if (!text) return null
  return (
    <div role="status" aria-live="polite" className="px-[var(--panel-pad)] py-2 text-sm text-text-secondary border-b border-border-subtle">
      {text}
    </div>
  )
}

/** "Written Nov 17, 08:05 (2 h ago) by the Claude routine." */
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
