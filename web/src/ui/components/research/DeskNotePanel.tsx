import { Link } from 'react-router'
import { Tag } from '../Tag'
import { FoldPanel, PanelBody } from '../Panel'
import { ago, spaced } from '../../../lib/num'
import type { Term } from '../HowToRead'
import { allSources, coinOf, fitLabel, isStale, nextNoteLine, noNoteYet, noteSources, thesisFor, thesisSummary, todayUtc, type NumberedSource } from '../../../lib/research'
import { subjectPath } from '../../../lib/thesis'
import type { CoinNote, DeskNote, Thesis } from '../../../lib/types'
import { GenerateStatus, ResearchGate, ResearchGuide, WrittenBy } from './ResearchState'
import type { Research } from './useResearch'

// Today's "Desk note" (docs/research-spec.md, Desk): Claude's short read per coin from the desk's own data and a web
// search, set against his theses, with its sources. Written on a schedule (09:05 UTC) only: there is no button to
// ask for one, since an on-demand market read invites the impulse the calm desk slows down. Read when Today opens;
// never polled.

const NOTE_TERMS: readonly Term[] = [
  ['Agrees / Disagrees / Mixed', 'whether the read lines up with the thesis you wrote for the coin. “No thesis” when you haven’t written one.'],
  ['Catalysts', 'scheduled or likely events the read expects could move the coin: unlocks, listings, macro dates, upgrades.'],
  ['Risks', 'what would make the read wrong.'],
  ['Watch', 'things worth a look today that aren’t tied to one coin’s card.'],
  ['[1], [2]…', 'the web pages the note drew on, numbered as in the full list at the bottom. They open in a new tab.'],
]

export function DeskNotePanel({ r, theses }: { r: Research; theses: Thesis[] | undefined }) {
  const note = r.feed?.note ?? null
  return (
    <FoldPanel title="Desk note" aside={note && <span className="text-xs text-text-secondary">{ago(note.created)}</span>}>
      <PanelBody>
        <GenerateStatus r={r} kind="note" />
        <ResearchGate r={r} empty={noNoteYet()}>
          {note ? <NoteBody note={note} theses={theses} /> : null}
        </ResearchGate>
        <ResearchGuide terms={NOTE_TERMS}>
          A short read per coin, written once a day after 09:05 UTC by Claude from the desk’s own data (the regime, Hyperliquid funding,
          open interest and moves, the scan’s ideas, your open trades and theses) and a web search for news and catalysts.
        </ResearchGuide>
      </PanelBody>
    </FoldPanel>
  )
}

function NoteBody({ note, theses }: { note: DeskNote; theses: Thesis[] | undefined }) {
  const older = note.created.slice(0, 10) < todayUtc()
  const sources = allSources(note.sources)
  return (
    <div className="flex flex-col gap-3 p-[var(--panel-pad)]">
      {older && <p className="m-0 text-sm text-text-secondary">This note is from an earlier day. {nextNoteLine()}</p>}
      {note.summary && <p className="m-0 text-base text-text-primary max-w-[110ch]">{spaced(note.summary)}</p>}
      {note.coins?.length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-2 2xl:grid-cols-3 gap-[var(--gutter)]">
          {note.coins.map((c) => (
            <CoinCard key={c.coin} c={c} sources={noteSources(note.sources, c.sources)} thesis={thesisFor(theses, c.coin)} thesesKnown={theses != null} />
          ))}
        </div>
      )}
      {note.watch?.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="label">Watch</span>
          <ul className="m-0 pl-5 list-disc text-sm text-text-primary">
            {note.watch.map((w, i) => (
              <li key={i}>{spaced(w)}</li>
            ))}
          </ul>
        </div>
      )}
      {sources.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer select-none text-text-secondary hover:text-text-primary w-fit">All sources ({sources.length})</summary>
          <SourceList sources={sources} className="mt-2" />
        </details>
      )}
      <WrittenBy created={note.created} model={note.model} />
    </div>
  )
}

function CoinCard({ c, sources, thesis, thesesKnown }: { c: CoinNote; sources: NumberedSource[]; thesis: Thesis | undefined; thesesKnown: boolean }) {
  const fit = fitLabel(c.thesis_fit)
  const to = subjectPath({ kind: 'asset', key: coinOf(c.coin) })
  return (
    <article className="flex flex-col gap-2 py-3 border-t border-border min-w-0">
      <header className="flex flex-wrap items-center gap-2">
        <span className="text-base font-medium text-text-primary">{c.coin}</span>
        <Tag tone={fit.tone}>{fit.text}</Tag>
      </header>
      {thesesKnown && (
        <p className="m-0 text-xs text-text-secondary">
          {thesis ? (
            <>
              Your thesis: {thesisSummary(thesis)}
              {isStale(thesis) ? ', due for review' : ''}.{' '}
              <Link to={to} className="link-btn">
                Edit thesis
              </Link>
            </>
          ) : (
            <Link to={to} className="link-btn">
              Write a thesis for {c.coin}
            </Link>
          )}
        </p>
      )}
      <p className="m-0 text-sm text-text-primary">{spaced(c.read)}</p>
      <Bullets label="Catalysts" items={c.catalysts} />
      <Bullets label="Risks" items={c.risks} />
      {sources.length > 0 && <SourceList sources={sources} />}
    </article>
  )
}

function Bullets({ label, items }: { label: string; items: string[] | undefined }) {
  if (!items?.length) return null
  return (
    <div className="flex flex-col gap-1">
      <span className="label">{label}</span>
      <ul className="m-0 pl-5 list-disc text-sm text-text-muted">
        {items.map((x, i) => (
          <li key={i}>{spaced(x)}</li>
        ))}
      </ul>
    </div>
  )
}

export function SourceList({ sources, className = '' }: { sources: NumberedSource[]; className?: string }) {
  return (
    <ul className={`m-0 p-0 list-none flex flex-col gap-1 text-xs ${className}`} aria-label="Sources">
      {sources.map((s) => (
        <li key={s.n} className="flex gap-2 min-w-0">
          <span className="text-text-secondary tabular flex-shrink-0">[{s.n}]</span>
          <a href={s.url} target="_blank" rel="noopener noreferrer" className="link-btn min-w-0 text-left" title={s.url}>
            {s.title}
          </a>
          <span className="text-text-secondary">{s.host}</span>
        </li>
      ))}
    </ul>
  )
}
