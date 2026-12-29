import type { ReactNode } from 'react'
import { Link, useNavigate } from 'react-router'
import { HowToRead, Panel, PanelBody, PanelHeader, PressButton, Tag } from '..'
import { boardApi } from '../../../lib/api'
import { ago, dayText, px, spaced } from '../../../lib/num'
import { SETUPS } from '../../../lib/places'
import { earlier, isLive, scoreText, standing, waitsFor, type CheckerScore, type ManualSetup } from '../../../lib/plans'

// A setup with one step, and the strongest thing against it. Arming one lets the desk decide on it by each account's mode;
// dropping one takes it off the page. Neither sends an order from here.

const targetText = (s: ManualSetup) => (s.targets.length ? s.targets.map((t) => px(t)).join(', ') : 'yours')

export function CheckerPanel({ v }: { v: CheckerScore }) {
  return (
    <Panel>
      <PanelHeader title="Is the checker right?" />
      <PanelBody className="p-[var(--panel-pad)]">
        <div className="flex flex-col gap-1 text-sm">
          <p className="m-0 text-text-secondary">{v.ready ? `${v.finished} setups have finished.` : `${v.finished} of ${v.of} setups have finished. Too few to judge it by.`}</p>
          <p className="m-0"><span className="text-text-muted">Kept: </span>{scoreText(v.keep)}.</p>
          <p className="m-0"><span className="text-text-muted">Dropped: </span>{scoreText(v.drop)}.</p>
        </div>
        <HowToRead>Every setup it answered, followed at its own prices after fees, whether anyone traded it or not. If the dropped ones do as well as the kept ones, the checker adds nothing.</HowToRead>
      </PanelBody>
    </Panel>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs text-text-muted">{label}</dt>
      <dd className="m-0 text-text-primary">{children}</dd>
    </div>
  )
}
const Lines = ({ of }: { of: readonly string[] }) => <ul className="m-0 pl-4 flex flex-col gap-1">{of.map((x) => <li key={x}>{spaced(x)}</li>)}</ul>

export function OneStep({ s, items, reload }: { s: ManualSetup; items: readonly ManualSetup[]; reload: () => void }) {
  const navigate = useNavigate()
  const at = standing(s)
  const c = s.check
  const old = earlier(s, items)
  const conj = s.conjecture ? 'started by Claude' : `by ${s.by}`
  const newer = s.replacedBy ? items.find((x) => x.id === s.replacedBy) : undefined
  const dropped = c?.call === 'drop' && !c.owner
  const canArm = isLive(s) && !!c && (s.state !== 'armed' || dropped)
  return (
    <>
      <Panel>
        <PanelHeader title={`${s.coin} ${s.side}`}>
          <Tag tone={at.tone}>{at.text}</Tag>
        </PanelHeader>
        <PanelBody className="p-[var(--panel-pad)]">
          <div className="flex flex-col gap-4 text-sm max-w-[110ch]">
            <p className="m-0 text-text-secondary">{at.why}</p>
            {newer && <p className="m-0"><Link className="link-btn" to={`${SETUPS}/${newer.id}`}>Open the setup that took its place</Link></p>}
            <dl className="m-0 grid grid-cols-2 sm:grid-cols-4 gap-3 tabular">
              <Row label="Entry">{s.entries.map((e) => px(e)).join(', ') || 'Market'}</Row>
              <Row label="Stop">{px(s.stop)}</Row>
              <Row label={s.plan?.exit === 'owner' && s.targets.length ? 'First level' : 'Target'}>{s.targets.length ? targetText(s) : 'Yours'}</Row>
              <Row label="Stands until">{s.expiresAt ? dayText(s.expiresAt) : 'No end'}</Row>
            </dl>
            <dl className="m-0 flex flex-col gap-3">
              <Row label="Waits for">{spaced(waitsFor(s))}</Row>
              {s.plan?.waits && s.plan.condition && <Row label="In its own words">{spaced(s.plan.condition)}</Row>}
              <Row label="Why">{spaced(s.rationale)}</Row>
              {s.invalidation && <Row label="What proves it wrong">{spaced(s.invalidation)}</Row>}
              <Row label="Written">{`${ago(s.createdAt)}, ${conj}`}</Row>
            </dl>
            {isLive(s) && (
              <div className="flex flex-wrap gap-2">
                {canArm && (
                  <PressButton tier="primary" waiting="Arming…" failed="Not armed" recheck={reload} onPress={async () => { await boardApi.arm(s.id); reload() }}
                    confirm={{ ask: 'The desk then decides on it when price gets there, by each account’s mode.', go: dropped ? 'Arm it anyway' : 'Arm it', keep: 'Not now' }}>
                    {dropped ? 'Arm it anyway' : 'Arm it'}
                  </PressButton>
                )}
                <PressButton tier="plain" waiting="Dropping…" failed="Not dropped" recheck={reload} onPress={async () => { await boardApi.drop(s.id); reload(); navigate(SETUPS) }}
                  confirm={{ ask: 'It leaves this page and doesn’t come back at these prices.', go: 'Drop it' }}>
                  Drop it
                </PressButton>
              </div>
            )}
          </div>
        </PanelBody>
      </Panel>
      {(s.plan || c) && <Panel>
        <PanelHeader title="The checker">
          {c && <span className="text-sm text-text-secondary">{ago(c.at)}</span>}
        </PanelHeader>
        <PanelBody className="p-[var(--panel-pad)]">
          {c ? (
            <dl className="m-0 flex flex-col gap-3 text-sm max-w-[110ch]">
              <Row label="It says">{c.call === 'drop' ? `Drop it${c.owner ? '. You armed it anyway' : ''}` : 'Keep it'}</Row>
              <Row label="The strongest thing against it">{spaced(c.objection)}</Row>
              <Row label="Why">{spaced(c.why)}</Row>
              <Row label="The last times this happened">{spaced(c.past)}</Row>
              {c.found.length > 0 && <Row label="What it found"><Lines of={c.found} /></Row>}
              {c.unknown.length > 0 && <Row label="What it couldn’t read"><Lines of={c.unknown} /></Row>}
              {c.sources.length > 0 && (
                <Row label="Sources">
                  <span className="flex flex-wrap gap-3">{c.sources.map((u) => <a key={u} className="link-btn" href={u} target="_blank" rel="noreferrer">{new URL(u).hostname.replace(/^www\./, '')}</a>)}</span>
                </Row>
              )}
            </dl>
          ) : (
            <p className="m-0 text-sm text-text-secondary">{isLive(s) ? 'No answer yet.' : 'It ended before the checker answered.'}</p>
          )}
        </PanelBody>
      </Panel>}
      {old.length > 0 && (
        <Panel>
          <PanelHeader title="Earlier versions" />
          <PanelBody className="p-[var(--panel-pad)]">
            <ul className="m-0 p-0 list-none flex flex-col gap-3 text-sm tabular">
              {old.map((x) => (
                <li key={x.id} className="flex flex-col gap-0.5">
                  <span><Link className="link-btn" to={`${SETUPS}/${x.id}`}>{ago(x.createdAt)}</Link>{`: entry ${x.entries.map((e) => px(e)).join(', ')}, stop ${px(x.stop)}, target ${targetText(x)}`}</span>
                  {x.check && <span className="text-text-secondary">Against it: {spaced(x.check.objection)}</span>}
                </li>
              ))}
            </ul>
          </PanelBody>
        </Panel>
      )}
    </>
  )
}
