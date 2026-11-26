import { useEffect, useState } from 'react'
import { Badge, EmptyBlock, ErrorBlock, HowToRead, SkeletonRows, LeanBar, PageContainer, Panel, PanelBody, PanelHeader, type Term, type Tone } from '../components'
import { errText, intel, type IntelFeed } from '../../lib/api'
import { ago } from '../../lib/num'
import type { RegimeThesis, Stance } from '../../../../src/intel/core/types.ts'
import { EvalSection } from './Eval'

// Regime (docs/intel-spec.md): the living regime thesis. One document about where the market sits, rewritten when new
// intelligence arrives (Glassnode's weekly report as the reference, every other open source weighed beside it), with
// how each source leans and a changelog of how the call moved. Read only: it informs his plans and never places one.

const STANCE: Record<Stance, { text: string; tone: Tone }> = {
  risk_off: { text: 'Risk-off', tone: 'red' },
  defensive: { text: 'Defensive', tone: 'amber' },
  neutral: { text: 'Neutral', tone: 'gray' },
  constructive: { text: 'Constructive', tone: 'info' },
  risk_on: { text: 'Risk-on', tone: 'green' },
}

const LINE_TEXT = { bull_confirm: 'Confirms the bull case', bear_trigger: 'Triggers the bear case', invalidation: 'Invalidates the thesis' } as const

const TERMS: readonly Term[] = [
  ['Lean', 'how a source reads the market from here, from −2 (strongly bearish) to +2 (strongly bullish).'],
  ['Weight', 'how much a read counts: the source’s weight times how firmly it says it. Glassnode carries the most; his own notes the least, since they repeat the others.'],
  ['Field', 'the weighted mean lean of every source, computed from the reads, never written by the model.'],
  ['Agreement', 'aligned (one side, little spread), split (spread out), contested (real weight on both sides) or thin (under three sources).'],
]

const signed = (x: number) => `${x > 0 ? '+' : ''}${x}`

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

  return (
    <PageContainer className="py-3 flex flex-col gap-[var(--gutter)]">
      <Panel>
        <PanelHeader title="Regime thesis">{feed?.thesis && <ThesisBadges t={feed.thesis} />}</PanelHeader>
        <PanelBody>
          {feed?.thesis ? (
            <ThesisView t={feed.thesis} />
          ) : error ? (
            <ErrorBlock message={error} onRetry={load} />
          ) : feed ? (
            <EmptyBlock label="No thesis yet. The intel workflow writes it (bun run intel seed, then bun run intel update)." />
          ) : (
            <SkeletonRows />
          )}
        </PanelBody>
      </Panel>
      {feed?.thesis && <Sources t={feed.thesis} />}
      {feed && feed.history.length > 0 && (
        <Panel>
          <PanelHeader title="Changelog" />
          <PanelBody>
            <ol className="m-0 list-none p-[var(--panel-pad)] flex flex-col gap-3">
              {feed.history.map((h) => (
                <li key={h.id} className="text-sm">
                  <div className="flex flex-wrap items-baseline gap-2">
                    <span className="font-medium text-text-primary">{h.phase}</span>
                    <span className="text-text-secondary text-xs">
                      {h.version ? `v${h.version} · ` : ''}
                      {h.created.slice(0, 10)}
                    </span>
                  </div>
                  <p className="m-0 mt-1 text-text-secondary">{h.changelog}</p>
                </li>
              ))}
            </ol>
          </PanelBody>
        </Panel>
      )}
      <EvalSection />
      <HowToRead terms={TERMS}>
        One document about where the market sits, rewritten when new intelligence arrives. Glassnode is the reference; every other source counts beside it. It informs your plans and never places one.
      </HowToRead>
    </PageContainer>
  )
}

function ThesisBadges({ t }: { t: RegimeThesis }) {
  const s = STANCE[t.stance]
  return (
    <>
      <Badge tone={s.tone}>{s.text}</Badge>
      <Badge tone="gray">{t.conviction} conviction</Badge>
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
          v{t.version} · written {ago(t.created)} · {t.source_reads.length} sources · field {c.label} ({signed(c.score)}), {c.agreement}
        </p>
      </div>
      {t.tldr && <p className="m-0 text-text-primary">{t.tldr}</p>}
      {t.macro && (
        <p className="m-0 text-text-secondary">
          <span className="text-text-primary font-medium">Macro. </span>
          {t.macro}
        </p>
      )}
      {t.alts && (
        <p className="m-0 text-text-secondary">
          <span className="text-text-primary font-medium">Alts. </span>
          {t.alts}
        </p>
      )}
      {t.lines.length > 0 && (
        <ul className="m-0 pl-4 flex flex-col gap-1">
          {t.lines.map((l, i) => (
            <li key={i}>
              <span className="text-text-primary font-medium">{LINE_TEXT[l.kind]}: </span>
              <span className="text-text-secondary">{l.text}</span>
            </li>
          ))}
        </ul>
      )}
      {t.key_levels.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="text-text-secondary">
              <tr>
                <th className="py-1 pr-3 font-normal">Metric</th>
                <th className="py-1 pr-3 font-normal">Level</th>
                <th className="py-1 pr-3 font-normal">Status</th>
                <th className="py-1 font-normal">Meaning</th>
              </tr>
            </thead>
            <tbody>
              {t.key_levels.map((k, i) => (
                <tr key={i} className="border-t border-border-subtle align-top">
                  <td className="py-1.5 pr-3 text-text-primary">{k.metric}</td>
                  <td className="py-1.5 pr-3 tabular-nums">{k.level}</td>
                  <td className="py-1.5 pr-3">{k.status}</td>
                  <td className="py-1.5 text-text-secondary">{k.meaning}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {t.scenarios.length > 0 && (
        <ul className="m-0 pl-0 list-none flex flex-col gap-1">
          {t.scenarios.map((x, i) => (
            <li key={i}>
              <span className="tabular-nums text-text-primary">{Math.round(x.probability * 100)}%</span> <span className="font-medium text-text-primary">{x.name}:</span> <span className="text-text-secondary">{x.path}</span>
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
                <span className="tabular-nums text-text-secondary">{x.date ?? 'TBD'}</span> <span className="text-text-primary">{x.event}</span> <span className="text-text-secondary">· {x.why}</span>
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
        <Badge tone={c.score <= -0.4 ? 'red' : c.score >= 0.4 ? 'green' : 'gray'}>
          Field {signed(c.score)} · {c.agreement}
        </Badge>
      </PanelHeader>
      <PanelBody>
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
                <div className="flex items-center gap-2">
                  <LeanBar lean={r.lean / 2} width={64} />
                  <span className="tabular-nums w-6 text-right">{signed(r.lean)}</span>
                  {r.url ? (
                    <a href={r.url} target="_blank" rel="noreferrer" className="text-text-primary underline decoration-border">
                      {r.name}
                    </a>
                  ) : (
                    <span className="text-text-primary">{r.name}</span>
                  )}
                  <span className="text-xs text-text-secondary">
                    {r.kind.replace('_', ' ')} · {(r.weight * r.confidence).toFixed(2)}
                  </span>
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
