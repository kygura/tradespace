import { useEffect, useState } from 'react'
import { Badge, EmptyBlock, ErrorBlock, PageContainer, Panel, PanelBody, PanelHeader, SkeletonRows, type Tone } from '../components'
import { errText, fiveYearApi, type FiveYearFeed } from '../../lib/api'
import { ago } from '../../lib/num'
import type { GateCondition, GateState } from '../../../../src/macro.ts'

// Five-year plan (src/five-year): prop payouts now, dry powder for the next bull season. The phase comes from the macro
// gate (src/macro.ts), scored live; the weekly job stores one read a week and queues a desk event when it changes.
// Read only: the gate times the build-up and the deployment, never whether the prop accounts trade now.

const STATE: Record<GateState, { text: string; tone: Tone }> = {
  open: { text: 'Open', tone: 'green' },
  partly: { text: 'Partly', tone: 'amber' },
  closed: { text: 'Closed', tone: 'red' },
  'n/a': { text: 'No data', tone: 'gray' },
}

const usd = (n: number) => `$${Math.round(n / 1000)}K`
const pct = (x: number) => `${Math.round(x * 100)}%`

function Th({ children }: { children: React.ReactNode }) {
  return <th className="py-1 pr-3 font-normal">{children}</th>
}

export function FiveYear() {
  const [feed, setFeed] = useState<FiveYearFeed | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = () => {
    setError(null)
    fiveYearApi
      .get()
      .then(setFeed)
      .catch((e) => setError(errText(e)))
  }
  useEffect(load, [])

  if (!feed)
    return (
      <PageContainer className="py-3">
        <Panel>
          <PanelHeader title="Five-year plan" />
          <PanelBody>{error ? <ErrorBlock message={error} onRetry={load} /> : <SkeletonRows rows={4} />}</PanelBody>
        </Panel>
      </PageContainer>
    )

  const { plan, gate, log } = feed
  const phase = gate ? plan.phases.find((p) => p.phase === gate.phase) : null
  return (
    <PageContainer className="py-3 flex flex-col gap-[var(--gutter)]">
      <Panel>
        <PanelHeader title="Five-year plan">
          {gate && <Badge tone={gate.phase === 3 ? 'green' : gate.phase === 2 ? 'info' : gate.phase === 4 ? 'amber' : 'gray'}>Phase {gate.phase}</Badge>}
        </PanelHeader>
        <PanelBody>
          <div className="p-[var(--panel-pad)] flex flex-col gap-3 text-sm">
            <p className="m-0 text-text-primary">{plan.goal}</p>
            {phase && gate ? (
              <div>
                <p className="m-0 text-base font-medium text-text-primary">
                  Phase {phase.phase}: {phase.name} · {gate.open}/7 open
                  {gate.partly ? `, ${gate.partly} partly` : ''} · confirmations {gate.confirmations.filter((c) => c.state === 'open').length}/2
                </p>
                <p className="m-0 mt-1 text-text-secondary">
                  <span className="text-text-primary font-medium">Prop accounts. </span>
                  {phase.prop}
                </p>
                <p className="m-0 mt-1 text-text-secondary">
                  <span className="text-text-primary font-medium">Dry powder. </span>
                  {phase.dryPowder}
                </p>
              </div>
            ) : (
              <p className="m-0 text-text-secondary">Live gate unavailable{feed.gateError ? `: ${feed.gateError}` : ''}.</p>
            )}
            <p className="m-0 text-xs text-text-secondary">{plan.gateNote}</p>
          </div>
        </PanelBody>
      </Panel>

      {gate && (
        <Panel>
          <PanelHeader title={`Macro gate · ${gate.date}`} />
          <PanelBody>
            <div className="overflow-x-auto p-[var(--panel-pad)]">
              <table className="w-full text-left text-xs">
                <thead className="text-text-secondary">
                  <tr>
                    <Th>#</Th>
                    <Th>Condition</Th>
                    <Th>State</Th>
                    <th className="py-1 font-normal">Tests</th>
                  </tr>
                </thead>
                <tbody>
                  {[...gate.conditions.map((c, i) => [String(i + 1), c] as const), ...gate.confirmations.map((c, i) => [`C${i + 1}`, c] as const)].map(([n, c]: readonly [string, GateCondition]) => (
                    <tr key={c.key} className="border-t border-border-subtle align-top">
                      <td className="py-1.5 pr-3 tabular-nums text-text-secondary">{n}</td>
                      <td className="py-1.5 pr-3 text-text-primary">{c.name}</td>
                      <td className="py-1.5 pr-3">
                        <Badge tone={STATE[c.state].tone}>{STATE[c.state].text}</Badge>
                      </td>
                      <td className="py-1.5 text-text-secondary">
                        {c.tests.map((t, i) => (
                          <div key={i}>
                            {t.ok === null ? '?' : t.ok ? '✓' : '✗'} {t.text}
                          </div>
                        ))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="m-0 mt-3 text-xs text-text-secondary tabular-nums">
                Weekly (computed): {gate.history.map((r) => `${r.date.slice(5)} ${r.open}/${r.of}${r.confirmed ? '+C' : ''}`).join(' · ')}
              </p>
            </div>
          </PanelBody>
        </Panel>
      )}

      <Panel>
        <PanelHeader title="Phases" />
        <PanelBody>
          <div className="overflow-x-auto p-[var(--panel-pad)]">
            <table className="w-full text-left text-xs">
              <thead className="text-text-secondary">
                <tr>
                  <Th>Phase</Th>
                  <Th>Gate</Th>
                  <Th>Prop accounts</Th>
                  <th className="py-1 font-normal">Dry powder</th>
                </tr>
              </thead>
              <tbody>
                {plan.phases.map((p) => (
                  <tr key={p.phase} className={`border-t border-border-subtle align-top ${gate?.phase === p.phase ? 'text-text-primary' : 'text-text-secondary'}`}>
                    <td className="py-1.5 pr-3 font-medium">
                      {p.phase}. {p.name}
                    </td>
                    <td className="py-1.5 pr-3">{p.rule}</td>
                    <td className="py-1.5 pr-3">{p.prop}</td>
                    <td className="py-1.5">{p.dryPowder}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </PanelBody>
      </Panel>

      <Panel>
        <PanelHeader title="Weekly gate log">
          <span className="text-xs text-text-secondary">
            every {feed.everyWeeks === 2 ? 'two weeks' : 'week'} · last run {feed.lastRunAt ? ago(feed.lastRunAt) : 'never'}
          </span>
        </PanelHeader>
        <PanelBody>
          {log.length ? (
            <ol className="m-0 list-none p-[var(--panel-pad)] flex flex-col gap-2 text-sm">
              {log.map((row) => (
                <li key={row.read.at}>
                  <span className="tabular-nums text-text-primary">{row.read.date}</span>{' '}
                  <span className="text-text-secondary">
                    {row.read.open}/7 open{row.read.partly ? `, ${row.read.partly} partly` : ''} · phase {row.read.phase}
                    {row.read.confirmed ? ' · both confirmations' : ''}
                  </span>
                  {row.changes.length > 0 && <p className="m-0 mt-0.5 text-xs text-text-primary">{row.changes.join('; ')}</p>}
                </li>
              ))}
            </ol>
          ) : (
            <EmptyBlock label="No weekly read stored yet. The first one lands on the next Sunday run (12:10 UTC)." />
          )}
        </PanelBody>
      </Panel>

      <Panel>
        <PanelHeader title="Dry powder when the bull starts" />
        <PanelBody>
          <div className="overflow-x-auto p-[var(--panel-pad)]">
            <table className="w-full text-left text-xs tabular-nums">
              <thead className="text-text-secondary">
                <tr>
                  <Th>Ramp</Th>
                  <Th>Prop return a year</Th>
                  {plan.dryPowder.timing.map((t) => (
                    <Th key={t.quarter}>
                      {t.name} ({pct(t.odds)})
                    </Th>
                  ))}
                  <th className="py-1 font-normal">Odds-weighted</th>
                </tr>
              </thead>
              <tbody>
                {plan.dryPowder.rows.map((r) => {
                  const line = r.ramp === plan.dryPowder.planLine.ramp && r.returnPa === plan.dryPowder.planLine.returnPa
                  return (
                    <tr key={`${r.ramp}-${r.returnPa}`} className={`border-t border-border-subtle ${line ? 'text-text-primary font-medium' : 'text-text-secondary'}`}>
                      <td className="py-1.5 pr-3">{r.ramp}</td>
                      <td className="py-1.5 pr-3">{pct(r.returnPa)}</td>
                      {r.atStart.map((v, i) => (
                        <td key={i} className="py-1.5 pr-3">
                          {usd(v)}
                        </td>
                      ))}
                      <td className="py-1.5">{usd(r.weighted)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            <p className="m-0 mt-2 text-xs text-text-secondary">Cash in his wallets after evaluation costs, all payouts withdrawn, flat sizing. Bold: the plan line.</p>
          </div>
        </PanelBody>
      </Panel>

      <Panel>
        <PanelHeader title="Milestones" />
        <PanelBody>
          <div className="overflow-x-auto p-[var(--panel-pad)]">
            <table className="w-full text-left text-xs">
              <thead className="text-text-secondary">
                <tr>
                  <Th>Expected</Th>
                  <Th>Gate</Th>
                  <Th>Prop accounts</Th>
                  <Th>Dry powder</Th>
                  <th className="py-1 font-normal">Check</th>
                </tr>
              </thead>
              <tbody>
                {plan.milestones.map((m) => (
                  <tr key={m.when} className="border-t border-border-subtle align-top text-text-secondary">
                    <td className="py-1.5 pr-3 text-text-primary">{m.when}</td>
                    <td className="py-1.5 pr-3">{m.gate}</td>
                    <td className="py-1.5 pr-3">{m.prop}</td>
                    <td className="py-1.5 pr-3">{m.dryPowder}</td>
                    <td className="py-1.5">{m.check}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </PanelBody>
      </Panel>

      <Panel>
        <PanelHeader title="Decisions" />
        <PanelBody>
          <div className="p-[var(--panel-pad)] grid gap-4 text-sm md:grid-cols-2">
            <div>
              <p className="m-0 mb-1 font-medium text-text-primary">Made</p>
              <ul className="m-0 pl-4 flex flex-col gap-1 text-text-secondary">
                {plan.decided.map((d) => (
                  <li key={d}>{d}</li>
                ))}
              </ul>
            </div>
            <div>
              <p className="m-0 mb-1 font-medium text-text-primary">Open, yours</p>
              <ul className="m-0 pl-4 flex flex-col gap-1 text-text-secondary">
                {plan.openDecisions.map((d) => (
                  <li key={d}>{d}</li>
                ))}
              </ul>
            </div>
          </div>
        </PanelBody>
      </Panel>
    </PageContainer>
  )
}
