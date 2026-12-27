import { useEffect, useState } from 'react'
import { Tag, DataTable, EmptyBlock, ErrorBlock, HowToRead, SkeletonRows, LeanBar, FoldPanel, PageContainer, Panel, PanelBody, PanelHeader, type Column, type Term, type Tone } from '../components'
import { AskWait } from '../components/AskWait'
import { useAskDone } from '../../lib/asks'
import { errText, intel, type IntelFeed } from '../../lib/api'
import { MINUS, ago, dayText, spaced } from '../../lib/num'
import type { RegimeThesis, Stance } from '../../../../src/intel/core/types.ts'
import { CycleSection } from './Cycle'
import { EvalSection } from './Eval'

// Regime (docs/intel-spec.md): the living regime thesis. One document about where the market sits, rewritten when new
// intelligence arrives (Glassnode's weekly report as the reference, every other open source weighed beside it), with
// how each source leans and a changelog of how the call moved. Read only: it informs his plans and never places one.

const STANCE: Record<Stance, { text: string; tone: Tone }> = {
  risk_off: { text: 'Risk-off', tone: 'red' },
  defensive: { text: 'Defensive', tone: 'amber' },
  neutral: { text: 'Neutral', tone: 'gray' },
  constructive: { text: 'Constructive', tone: 'gray' },
  risk_on: { text: 'Risk-on', tone: 'green' },
}

const LINE_TEXT = { bull_confirm: 'Confirms the bull case', bear_trigger: 'Triggers the bear case', invalidation: 'Invalidates the thesis' } as const

const TERMS: readonly Term[] = [
  ['Lean', 'how a source reads the market from here, from −2 (strongly bearish) to +2 (strongly bullish).'],
  ['Order', 'how much a read counts: the source’s weight times how firmly it says it. Glassnode carries the most; his own notes the least, since they repeat the others.'],
  ['Together', 'the weighted mean lean of every source, computed from the reads, never written by the model.'],
  ['Agreement', 'aligned (one side, little spread), split (spread out), contested (real weight on both sides) or thin (under three sources).'],
]

const signed = (x: number) => `${x > 0 ? '+' : ''}${x}`.replace('-', MINUS)

const LEVEL_COLS: Column<RegimeThesis['key_levels'][number]>[] = [
  { key: 'metric', label: 'Metric', priority: 1, render: (k) => k.metric },
  { key: 'level', label: 'Level', priority: 1, render: (k) => spaced(k.level), list: 'end' },
  { key: 'status', label: 'Status', priority: 1, render: (k) => k.status },
  { key: 'meaning', label: 'Meaning', priority: 1, render: (k) => <span className="text-text-secondary">{k.meaning}</span>, list: 'line' },
]

export function Regime() {
  const [feed, setFeed] = useState<IntelFeed | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = () => {
    setError(null)
    intel
      .get()
      .then(setFeed)
      .catch((e) => setError(errText(e)))
  }
  useEffect(load, [])
  const ask = feed?.ask
  useAskDone(ask, load)

  const thesis = feed?.thesis
  return (
    <PageContainer title="Regime" quiet className="flex flex-col gap-[var(--gutter)]">
      <div className={thesis ? 'cols' : undefined}>
        <div>
          <Panel>
            <PanelHeader title="Regime">{thesis && <ThesisBadges t={thesis} />}</PanelHeader>
            <PanelBody>
              <HowToRead>
                One document about where the market sits, rewritten when new intelligence arrives. Glassnode is the reference; every other source counts beside it. It informs your plans and never places one.
              </HowToRead>
              {ask?.state === 'running' && <AskWait doing={thesis ? 'Claude is rewriting this page.' : 'Claude is writing the first one.'} className="px-[var(--panel-pad)] py-2" />}
              {ask?.state === 'failed' && ask.createdAt > (thesis?.created ?? '') && <p className="m-0 px-[var(--panel-pad)] py-2 text-sm text-text-secondary">The last rewrite didn’t finish{thesis ? ', so this is the version before it' : ''}. {ask.error}</p>}
              {thesis ? (
                <ThesisView t={thesis} />
              ) : error ? (
                <ErrorBlock message={error} onRetry={load} />
              ) : feed ? (
                <EmptyBlock label="Nothing written yet. It shows here when the first intelligence arrives." />
              ) : (
                <SkeletonRows />
              )}
            </PanelBody>
          </Panel>
        </div>
        {thesis && (
          <div>
            <Sources t={thesis} />
            {feed.history.length > 0 && (
              <FoldPanel defaultOpen title="How the call moved">
                <PanelBody>
                  <ol className="rows">
                    {feed.history.map((h) => (
                      <li key={h.id}>
                        <span className="flex flex-wrap items-baseline justify-between gap-x-3">
                          <b>{h.phase}</b>
                          <small>{dayText(h.created)}</small>
                        </span>
                        <p>{h.changelog}</p>
                      </li>
                    ))}
                  </ol>
                </PanelBody>
              </FoldPanel>
            )}
          </div>
        )}
      </div>
      <CycleSection />
      <EvalSection />
    </PageContainer>
  )
}

function ThesisBadges({ t }: { t: RegimeThesis }) {
  const s = STANCE[t.stance]
  return (
    <>
      <Tag tone={s.tone}>{s.text}</Tag>
      <Tag tone="gray">{t.conviction} conviction</Tag>
    </>
  )
}

function ThesisView({ t }: { t: RegimeThesis }) {
  const c = t.consensus
  return (
    <div className="p-[var(--panel-pad)] flex flex-col gap-4 text-sm">
      <div>
        <p className="m-0 text-base font-medium text-text-primary">{t.phase}</p>
        <p className="m-0 mt-1 text-xs text-text-secondary">
          Written {ago(t.created)} from {t.source_reads.length} sources. Together they lean {c.label} ({signed(c.score)}) and are {c.agreement}.
        </p>
      </div>
      {t.tldr && <p className="m-0 text-text-primary">{spaced(t.tldr)}</p>}
      {t.macro && (
        <p className="m-0 text-text-secondary">
          <span className="text-text-primary font-medium">Macro. </span>
          {spaced(t.macro)}
        </p>
      )}
      {t.alts && (
        <p className="m-0 text-text-secondary">
          <span className="text-text-primary font-medium">Alts. </span>
          {spaced(t.alts)}
        </p>
      )}
      {t.lines.length > 0 && (
        <ul className="m-0 pl-4 flex flex-col gap-1">
          {t.lines.map((l, i) => (
            <li key={i}>
              <span className="text-text-primary font-medium">{LINE_TEXT[l.kind]}: </span>
              <span className="text-text-secondary">{spaced(l.text)}</span>
            </li>
          ))}
        </ul>
      )}
      {t.key_levels.length > 0 && (
        <div className="-mx-[var(--panel-pad)] border-y border-border-subtle">
          <DataTable columns={LEVEL_COLS} rows={t.key_levels} rowKey={(k) => `${k.metric} ${k.level}`} />
        </div>
      )}
      {t.scenarios.length > 0 && (
        <ul className="m-0 pl-0 list-none flex flex-col gap-1">
          {t.scenarios.map((x, i) => (
            <li key={i}>
              <span className="tabular-nums text-text-primary">{Math.round(x.probability * 100)}%</span> <span className="font-medium text-text-primary">{x.name}:</span> <span className="text-text-secondary">{spaced(x.path)}</span>
            </li>
          ))}
        </ul>
      )}
      {t.catalysts.some((x) => x.status === 'upcoming') && (
        <ul className="m-0 pl-0 list-none flex flex-col gap-1">
          {t.catalysts
            .filter((x) => x.status === 'upcoming')
            .map((x, i) => (
              <li key={i}>
                <span className="tabular-nums text-text-secondary">{x.date ? dayText(x.date) : 'No date yet'}</span> <span className="text-text-primary">{x.event}</span> <span className="text-text-secondary">{spaced(x.why)}</span>
              </li>
            ))}
        </ul>
      )}
      {t.changes.length > 0 && (
        <div>
          <p className="m-0 text-xs text-text-secondary">What this version changed</p>
          <ul className="m-0 mt-1 pl-4 flex flex-col gap-1">
            {t.changes.map((x, i) => (
              <li key={i} className="text-text-secondary">
                <span className="text-text-primary">{x.what}:</span> {x.from ? `${x.from} → ` : ''}
                {x.to}. {x.because}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

function Sources({ t }: { t: RegimeThesis }) {
  const c = t.consensus
  const reads = [...t.source_reads].sort((a, b) => b.weight * b.confidence - a.weight * a.confidence)
  const ref = c.reference ? t.source_reads.find((r) => r.source === c.reference!.source) : null
  return (
    <Panel>
      <PanelHeader title="How the sources lean">
        <Tag tone={c.score <= -0.4 ? 'red' : c.score >= 0.4 ? 'green' : 'gray'}>
          Together {signed(c.score)}
        </Tag>
      </PanelHeader>
      <PanelBody>
        <HowToRead terms={TERMS}>What each source says about the market from here, the firmest and most trusted first.</HowToRead>
        <div className="p-[var(--panel-pad)] flex flex-col gap-3 text-sm">
          {ref ? (
            <p className="m-0 text-text-secondary">
              <span className="text-text-primary font-medium">Reference, {ref.name}: </span>
              {ref.claim} {c.reference_vs_field === 'agrees' ? 'The rest of the field agrees.' : c.reference_vs_field === 'differs' ? 'The rest of the field differs.' : ''}
            </p>
          ) : (
            <p className="m-0 text-text-secondary">Glassnode had nothing new in this version.</p>
          )}
          {t.agreement_notes && <p className="m-0 text-text-secondary">{t.agreement_notes}</p>}
          <ul className="m-0 p-0 list-none flex flex-col gap-2">
            {reads.map((r) => (
              <li key={r.source} className="flex flex-col gap-1 border-t border-border-subtle pt-2">
                <div className="flex flex-wrap items-center gap-2">
                  <LeanBar lean={r.lean / 2} width={64} />
                  <span className="tabular-nums w-6 flex-none text-right">{signed(r.lean)}</span>
                  {r.url ? (
                    <a href={r.url} target="_blank" rel="noreferrer" className="text-text-primary underline decoration-border">
                      {r.name}
                    </a>
                  ) : (
                    <span className="text-text-primary">{r.name}</span>
                  )}
                  <span className="text-xs text-text-secondary">{r.kind.replace(/_/g, ' ')}</span>
                </div>
                <p className="m-0 text-text-secondary">{r.claim}</p>
              </li>
            ))}
          </ul>
        </div>
      </PanelBody>
    </Panel>
  )
}
