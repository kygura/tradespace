import { useEffect, useMemo, useState } from 'react'
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router'
import { Tag, Button, EmptyBlock, ErrorBlock, FoldPanel, HowToRead, PageContainer, Panel, PanelBody, PanelHeader, Segmented, SkeletonRows, type SegmentOption, type Tone } from '../components'
import { useMinuteNow } from '../components/plan/useMinuteNow'
import { thesisApi } from '../../lib/api'
import { useVisiblePoll, type Loaded } from '../../lib/hooks'
import { ago, spaced } from '../../lib/num'
import { THESES } from '../../lib/places'
import {
  brokenClaims,
  buildRevision,
  checkText,
  cleanAsset,
  CLAIM_MAX,
  defaultDirection,
  evidenceView,
  hasWarning,
  isBroken,
  keptInvalidations,
  newestFirst,
  observedText,
  orderItems,
  parseSubjectInput,
  POLARITY_TEXT,
  REASON_MAX,
  revLine,
  splitClaims,
  STANCE_TEXT,
  STATUS_TEXT,
  subjectLabel,
  subjectPath,
  SUMMARY_MAX,
  thesisErrorText,
  type Direction,
  type LedgerClaim,
  type LedgerThesisStatus,
  type ReviseForm,
  type ThesisListItem,
  type ThesisMemory,
  type ThesisStance,
  type ThesisSubject,
} from '../../lib/thesis'

// Theses (docs/THESIS.md): one living thesis per coin or theme, kept in the ledger. The list is on the left (on a phone,
// the whole screen until one is opened), the open thesis on the right at /research/theses/:kind/:key. Claims are checked by the
// watch every five minutes; nothing on this page sets a status.

type Filter = LedgerThesisStatus | 'all'
const FILTERS: readonly SegmentOption<Filter>[] = [
  { value: 'open', label: 'Open' },
  { value: 'invalidated', label: 'Invalidated' },
  { value: 'closed', label: 'Closed' },
  { value: 'all', label: 'All' },
]

const STANCES: readonly SegmentOption<ThesisStance>[] = [
  { value: 'long', label: 'Long', tone: 'green' },
  { value: 'neutral', label: 'Neutral' },
  { value: 'short', label: 'Short', tone: 'red' },
]

const STATUS_TONE: Record<LedgerThesisStatus, Tone> = { open: 'gray', invalidated: 'red', closed: 'gray' }

const STANCE_TONE: Record<ThesisStance, Tone> = { long: 'green', neutral: 'gray', short: 'red' }

/** Where a claim or a “wrong if” stands, in plain words. */
const CLAIM_TEXT: Record<LedgerClaim['status'], string> = { unknown: 'Not checked', supported: 'Holds', contradicted: 'Doesn’t hold', clear: 'Not reached', triggered: 'Reached' }

const WARN_TITLE = 'A claim is contradicted or a “wrong if” has triggered'

function Warn() {
  return (
    <Tag tone="amber" className="font-medium">
      <span aria-hidden="true" title={WARN_TITLE}>!</span>
      <span className="sr-only">{WARN_TITLE}</span>
    </Tag>
  )
}

const sameSubject = (a: ThesisSubject | null, b: ThesisSubject) => !!a && a.kind === b.kind && a.key === b.key

export function Theses() {
  const { kind, key } = useParams()
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const [filter, setFilter] = useState<Filter>('open')
  const [composing, setComposing] = useState(false)
  const list = useVisiblePoll(() => thesisApi.list(filter === 'all' ? '' : filter).then((r) => r.items), 60_000, [filter])

  // Links from before the ledger: ?coin=ETH.
  const coin = params.get('coin')
  if (!kind && coin && cleanAsset(coin)) return <Navigate to={subjectPath({ kind: 'asset', key: cleanAsset(coin) })} replace />

  const selected: ThesisSubject | null = (kind === 'asset' || kind === 'theme') && key ? { kind, key } : null
  const showDetail = selected != null || composing
  // With none picked the newest one is open. On a phone the list has the screen until one is.
  const newest = showDetail ? null : (orderItems(list.data ?? [])[0]?.thesis.subject ?? null)

  return (
    <PageContainer title={selected ? `${subjectLabel(selected)} thesis` : 'Theses'} quiet>
      <div className={`grid gap-[var(--gutter)] md:items-start ${showDetail || newest ? 'md:grid-cols-[minmax(240px,300px)_minmax(0,1fr)]' : ''}`}>
        <div className={showDetail ? 'hidden md:block' : ''}>
          <ThesisList
            list={list}
            filter={filter}
            onFilter={setFilter}
            selected={selected ?? newest}
            onNew={() => {
              setComposing(true)
              if (selected) navigate(THESES)
            }}
          />
        </div>
        {showDetail && (
          <div className="min-w-0 flex flex-col gap-[var(--gutter)]">
            <Link to={THESES} onClick={() => setComposing(false)} className="tap md:hidden text-sm text-text-secondary w-fit">
              ← All theses
            </Link>
            {selected ? (
              <ThesisDetail
                key={`${selected.kind}/${selected.key}`}
                subject={selected}
                onChanged={list.refetch}
              />
            ) : (
              <NewThesis
                onCancel={() => setComposing(false)}
                onSaved={(s) => {
                  setComposing(false)
                  list.refetch()
                  navigate(subjectPath(s))
                }}
              />
            )}
          </div>
        )}
        {newest && (
          <div className="hidden md:block min-w-0">
            <ThesisDetail key={`${newest.kind}/${newest.key}`} subject={newest} onChanged={list.refetch} />
          </div>
        )}
      </div>
    </PageContainer>
  )
}

// ---- The list ----

function ThesisList({ list, filter, onFilter, selected, onNew }: { list: Loaded<ThesisListItem[]>; filter: Filter; onFilter: (f: Filter) => void; selected: ThesisSubject | null; onNew: () => void }) {
  const now = useMinuteNow()
  const items = useMemo(() => orderItems(list.data ?? []), [list.data])
  return (
    <Panel>
      <PanelHeader title="All theses">
        <Button tier="plain" onClick={onNew}>
          New thesis
        </Button>
      </PanelHeader>
      <PanelBody>
        <div className="px-[var(--panel-pad)] pt-3">
          <Segmented options={FILTERS} value={filter} onChange={onFilter} label="Show theses" className="seg--wrap" />
        </div>
        {list.error && list.data && <ErrorBlock since={list.readAt} message={list.error} onRetry={list.refetch} />}
        {!list.data ? (
          list.error ? (
            <ErrorBlock message={list.error} onRetry={list.refetch} />
          ) : (
            <SkeletonRows rows={4} />
          )
        ) : items.length === 0 ? (
          <EmptyBlock label={filter === 'open' ? 'No open theses. Write one, or let the research routine.' : 'Nothing here.'} />
        ) : (
          <ul className="m-0 p-0 list-none mt-2">
            {items.map((x) => (
              <ListRow key={x.thesis.id} x={x} now={now} active={sameSubject(selected, x.thesis.subject)} />
            ))}
          </ul>
        )}
        <HowToRead className="px-[var(--panel-pad)] py-2 border-t border-border">
          One living thesis per coin or theme. The watch checks each claim every five minutes against the tape; a triggered “wrong if” ends the thesis.
        </HowToRead>
      </PanelBody>
    </Panel>
  )
}

function ListRow({ x, now, active }: { x: ThesisListItem; now: number; active: boolean }) {
  const { thesis, head, claims } = x
  return (
    <li className="border-t border-border-subtle first:border-t-0">
      <Link
        to={subjectPath(thesis.subject)}
        aria-current={active ? 'page' : undefined}
        className={`flex flex-col gap-1 px-[var(--panel-pad)] py-3 no-underline text-inherit hover:bg-hover ${active ? 'md:bg-selected' : ''}`}
      >
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-base font-medium text-text-primary break-all">{subjectLabel(thesis.subject)}</span>
          {thesis.subject.kind === 'theme' && <span className="text-xs text-text-secondary">theme</span>}
          <Tag tone={STANCE_TONE[thesis.stance]}>{STANCE_TEXT[thesis.stance]}</Tag>
          {thesis.status !== 'open' && <Tag tone={STATUS_TONE[thesis.status]}>{STATUS_TEXT[thesis.status]}</Tag>}
          {hasWarning(claims) && <Warn />}
        </span>
        <span className="text-xs text-text-secondary tabular">{revLine(head, now)}</span>
      </Link>
    </li>
  )
}

// ---- The detail ----

function ThesisDetail({ subject, onChanged }: { subject: ThesisSubject; onChanged: () => void }) {
  const now = useMinuteNow()
  const d = useVisiblePoll(() => thesisApi.get(subject), 60_000, [subject.kind, subject.key])
  const reload = () => {
    d.refetch()
    onChanged()
  }

  if (!d.data) {
    if (d.loading) return <Panel><PanelBody><SkeletonRows rows={5} /></PanelBody></Panel>
    if (d.error && d.status !== 404) return <Panel><PanelBody><ErrorBlock message={d.error} onRetry={d.refetch} /></PanelBody></Panel>
    return (
      <>
        <Panel>
          <PanelBody>
            <EmptyBlock label={`No thesis for ${subject.key} yet.`} />
          </PanelBody>
        </Panel>
        <RevisePanel subject={subject} memory={null} onSaved={reload} />
      </>
    )
  }
  const m = d.data
  const { thesis, head } = m
  const live = m.claims
  const groups = splitClaims(live)
  const broken = brokenClaims(live)
  const open = thesis.status === 'open'

  return (
    <div className="cols">
      <div>
        {d.error && <ErrorBlock since={d.readAt} message={d.error} onRetry={d.refetch} />}
        <Panel>
          <PanelHeader title={subjectLabel(thesis.subject)}>
            <Tag tone={STANCE_TONE[thesis.stance]}>{STANCE_TEXT[thesis.stance]}</Tag>
            <Tag tone={STATUS_TONE[thesis.status]}>{STATUS_TEXT[thesis.status]}</Tag>
          </PanelHeader>
          <PanelBody>
            {thesis.status === 'invalidated' && (
              <div role="status" className="px-[var(--panel-pad)] py-3 bg-red-bg text-red-text text-sm flex flex-col gap-1">
                <strong className="font-medium">Invalidated: the thesis was wrong by its own test.</strong>
                {broken.length === 0 && <span>No claim shows as triggered now; the earlier versions say why.</span>}
                {broken.map((c) => (
                  <span key={c.id}>
                    {spaced(c.text)} <span className="tabular">({checkText(c.check)}, {observedText(c, now)})</span>
                  </span>
                ))}
              </div>
            )}
            {thesis.status === 'closed' && <p className="m-0 px-[var(--panel-pad)] py-3 bg-elevated text-sm text-text-secondary">Closed. Saving a new version opens a new thesis.</p>}
            <div className="p-[var(--panel-pad)] flex flex-col gap-3">
              <p className="m-0 text-base text-text-primary max-w-[90ch] whitespace-pre-line">{spaced(head.summary)}</p>
              {head.reason && (
                <p className="m-0 text-sm text-text-secondary max-w-[90ch] whitespace-pre-line">
                  <span className="font-medium text-text-primary">What changed: </span>
                  {spaced(head.reason)}
                </p>
              )}
              <small className="text-xs text-text-secondary tabular">{revLine(head, now)}</small>
            </div>
            <ClaimGroup title="Claims" rows={groups.claims} empty="No claims yet." now={now} />
            <ClaimGroup title="Wrong if" rows={groups.wrongIf} empty="No “wrong if” yet." now={now} />
          </PanelBody>
        </Panel>
        <Panel>
          <PanelHeader title="Evidence" />
          <PanelBody>
            {m.evidence.length === 0 ? <EmptyBlock label="No evidence filed yet." /> : <EvidenceList rows={m.evidence} claims={live} now={now} />}
          </PanelBody>
        </Panel>
      </div>
      <div>
        <RevisePanel subject={thesis.subject} memory={m} onSaved={reload} />
        <FoldPanel title={`Earlier versions (${m.revisions.length})`}>
          <ul className="rows">
            {m.revisions.map((r) => (
              <li key={r.rev}>
                <small>
                  {revLine(r, now)}, {STANCE_TEXT[r.stance].toLowerCase()}
                </small>
                {r.reason && <span>{spaced(r.reason)}</span>}
                <p className="whitespace-pre-line">{spaced(r.summary)}</p>
              </li>
            ))}
          </ul>
        </FoldPanel>
        {open && <ClosePanel id={thesis.id} onClosed={reload} />}
      </div>
    </div>
  )
}

function ClaimGroup({ title, rows, empty, now }: { title: string; rows: LedgerClaim[]; empty: string; now: number }) {
  return (
    <section className="border-t border-border" aria-label={title}>
      <h3 className="label m-0 px-[var(--panel-pad)] pt-3 pb-1">{title}</h3>
      {rows.length === 0 ? (
        <p className="m-0 px-[var(--panel-pad)] pb-3 text-sm text-text-secondary">{empty}</p>
      ) : (
        <ul className="m-0 p-0 list-none">
          {rows.map((c) => (
            <li key={c.id} className="px-[var(--panel-pad)] py-3 border-t border-border-subtle first:border-t-0 flex flex-col gap-1">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <ClaimStatus c={c} />
                <span className="text-sm text-text-primary min-w-0 break-words">{spaced(c.text)}</span>
              </span>
              <span className="text-xs text-text-secondary tabular">
                {checkText(c.check)}, {observedText(c, now)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function ClaimStatus({ c }: { c: LedgerClaim }) {
  const tone: Tone = isBroken(c) ? 'red' : c.status === 'supported' || c.status === 'clear' ? 'green' : 'gray'
  return <Tag tone={tone}>{CLAIM_TEXT[c.status]}</Tag>
}

function EvidenceList({ rows, claims, now }: { rows: ThesisMemory['evidence']; claims: LedgerClaim[]; now: number }) {
  const claimText = (id: string | null) => (id ? claims.find((c) => c.id === id)?.text : null)
  return (
    <ul className="m-0 p-0 list-none">
      {newestFirst(rows).map((e) => {
        const v = evidenceView(e)
        const about = claimText(e.claimId)
        return (
          <li key={e.id} className="px-[var(--panel-pad)] py-3 border-t border-border-subtle first:border-t-0 flex flex-col gap-1">
            <span className="text-sm min-w-0 break-words">
              {v.href ? (
                <a href={v.href} target="_blank" rel="noreferrer noopener" className="text-text-primary underline">
                  {v.title}
                </a>
              ) : (
                <span className="text-text-primary">{v.title}</span>
              )}
            </span>
            <span className="text-xs text-text-secondary tabular">
              {POLARITY_TEXT[e.polarity]}, {v.meta}, {ago(e.at, now)}
              {about ? `, on “${about}”` : ''}
            </span>
            {e.note && <span className="text-sm text-text-secondary">{e.note}</span>}
          </li>
        )
      })}
    </ul>
  )
}

// ---- Writing ----

function RevisePanel({ subject, memory, onSaved }: { subject: ThesisSubject; memory: ThesisMemory | null; onSaved: () => void }) {
  const revising = memory?.thesis.status === 'open'
  return (
    <Panel>
      <PanelHeader title={revising ? 'Change it' : memory ? 'Write a new thesis' : `Write a thesis for ${subject.key}`} />
      <PanelBody>
        <ReviseFormView
          key={memory ? `${memory.thesis.id}:${memory.thesis.headRev}` : 'new'}
          subject={subject}
          base={revising ? memory : null}
          onSaved={() => onSaved()}
        />
      </PanelBody>
    </Panel>
  )
}

function NewThesis({ onCancel, onSaved }: { onCancel: () => void; onSaved: (s: ThesisSubject) => void }) {
  const [kind, setKind] = useState<'asset' | 'theme'>('asset')
  const [raw, setRaw] = useState('')
  const parsed = raw.trim() ? parseSubjectInput(kind, raw) : null
  const subject = parsed && !('error' in parsed) ? parsed : null
  return (
    <Panel>
      <PanelHeader title="New thesis">
        <Button tier="plain" onClick={onCancel}>
          Cancel
        </Button>
      </PanelHeader>
      <PanelBody>
        <div className="p-[var(--panel-pad)] flex flex-col gap-3">
          <Segmented
            options={[{ value: 'asset', label: 'Coin' }, { value: 'theme', label: 'Theme' }] as const}
            value={kind}
            onChange={setKind}
            label="Subject"
            className="w-fit"
          />
          <label className="field" style={{ maxWidth: 320 }}>
            <span className="label">{kind === 'asset' ? 'Coin' : 'Theme'}</span>
            <input value={raw} onChange={(e) => setRaw(e.target.value)} placeholder={kind === 'asset' ? 'ETH' : 'eth-etf-flows'} autoComplete="off" spellCheck={false} autoCapitalize="none" />
          </label>
          {subject && <span className="text-xs text-text-secondary">Saved as {subject.kind} {subject.key}.</span>}
        </div>
        {subject ? <ReviseFormView key={`${subject.kind}/${subject.key}`} subject={subject} base={null} onSaved={() => onSaved(subject)} /> : <p className="m-0 px-[var(--panel-pad)] pb-3 text-sm text-text-secondary">Name the coin or theme first.</p>}
      </PanelBody>
    </Panel>
  )
}

function ReviseFormView({ subject, base, onSaved }: { subject: ThesisSubject; base: ThesisMemory | null; onSaved: () => void }) {
  const live = base?.claims ?? []
  const [f, setF] = useState<ReviseForm>(() => ({
    stance: base?.thesis.stance ?? 'long',
    summary: base?.head.summary ?? '',
    reason: '',
    level: '',
    direction: defaultDirection(base?.thesis.stance ?? 'long'),
    asset: subject.kind === 'asset' ? subject.key : '',
    extra: '',
    retire: [],
  }))
  const [dirTouched, setDirTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const set = (patch: Partial<ReviseForm>) => {
    setF((x) => ({ ...x, ...patch }))
    setError(null)
    setDone(null)
  }
  const built = buildRevision(f, live)
  const wrongIfLeft = keptInvalidations(live, f.retire)

  useEffect(() => {
    setDone(null)
  }, [base?.thesis.headRev])

  const save = async () => {
    if (!built.ok) return
    setBusy(true)
    setError(null)
    try {
      const r = await thesisApi.revise(subject, built.body)
      setDone(r.created ? 'Thesis opened.' : `Saved as version ${r.revision.rev}.`)
      onSaved()
    } catch (e) {
      setError(thesisErrorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="p-[var(--panel-pad)] flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <div className="flex flex-col gap-1">
        <span className="label">Stance</span>
        <Segmented
          options={STANCES}
          value={f.stance}
          onChange={(stance) => {
            set({ stance })
            if (!dirTouched) setF((x) => ({ ...x, stance, direction: defaultDirection(stance) }))
          }}
          label="Stance"
          className="w-fit"
        />
      </div>
      <label className="field">
        <span className="label">Summary</span>
        <textarea value={f.summary} onChange={(e) => set({ summary: e.target.value })} rows={4} maxLength={SUMMARY_MAX} className="w-full" placeholder="The view as it stands." />
      </label>
      <label className="field">
        <span className="label">What changed and why</span>
        <textarea value={f.reason} onChange={(e) => set({ reason: e.target.value })} rows={2} maxLength={REASON_MAX} className="w-full" placeholder="Shown on the thesis as “What changed”." />
      </label>

      <fieldset className="m-0 p-0 border-0 min-w-0 flex flex-col gap-2">
        <legend className="label p-0 mb-1">Wrong if</legend>
        <div className="flex flex-wrap items-start gap-2">
          {subject.kind === 'theme' && (
            <label className="field" style={{ width: 110 }}>
              <span className="label">Coin</span>
              <input value={f.asset} onChange={(e) => set({ asset: e.target.value })} placeholder="ETH" autoComplete="off" spellCheck={false} />
            </label>
          )}
          <div className="flex flex-col gap-1">
            <span className="label">Price is</span>
            <Segmented
              options={[{ value: 'above', label: 'Above' }, { value: 'below', label: 'Below' }] as readonly SegmentOption<Direction>[]}
              value={f.direction}
              onChange={(direction) => {
                setDirTouched(true)
                set({ direction })
              }}
              label="Wrong if the price is"
            />
          </div>
          <label className="field" style={{ width: 150 }}>
            <span className="label">Level</span>
            <input value={f.level} onChange={(e) => set({ level: e.target.value })} inputMode="decimal" autoComplete="off" placeholder="Price" />
          </label>
        </div>
        <p className="m-0 text-xs text-text-secondary">
          The watch checks this against the Hyperliquid mark. Spanish numbers are fine: 1.234 is 1234.
          {wrongIfLeft > 0 ? ` ${wrongIfLeft} “wrong if” already stands; a new one adds to it.` : ''}
        </p>
      </fieldset>

      {live.length > 0 && (
        <fieldset className="m-0 p-0 border-0 min-w-0 flex flex-col gap-1">
          <legend className="label p-0 mb-1">Retire</legend>
          {live.map((c) => (
            <label key={c.id} className="flex items-start gap-2 text-sm text-text-secondary">
              <input
                type="checkbox"
                className="mt-1 flex-shrink-0"
                checked={f.retire.includes(c.id)}
                onChange={(e) => set({ retire: e.target.checked ? [...f.retire, c.id] : f.retire.filter((id) => id !== c.id) })}
              />
              <span className="min-w-0 break-words">
                {c.kind === 'invalidation' ? 'Wrong if: ' : ''}
                {spaced(c.text)}
              </span>
            </label>
          ))}
        </fieldset>
      )}

      <label className="field">
        <span className="label">Other claims, one per line (optional)</span>
        <textarea value={f.extra} onChange={(e) => set({ extra: e.target.value })} rows={2} className="w-full" maxLength={CLAIM_MAX * 6} placeholder="Open interest keeps building" />
        <span className="text-xs text-text-secondary">Written down only: the watch can’t check these yet, so they read as unknown.</span>
      </label>

      {error && (
        <p role="alert" className="m-0 text-sm text-red-text">
          {error}
        </p>
      )}
      {done && !error && (
        <p role="status" className="m-0 text-sm text-text-secondary">
          {done}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button tier="primary" type="submit" disabled={busy || !built.ok}>
          {base ? 'Save the change' : 'Save thesis'}
        </Button>
        {!built.ok && <span className="text-xs text-text-secondary">{built.problem}</span>}
      </div>
    </form>
  )
}

function ClosePanel({ id, onClosed }: { id: string; onClosed: () => void }) {
  const [armed, setArmed] = useState(false)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const close = async () => {
    setBusy(true)
    setError(null)
    try {
      await thesisApi.close(id, reason.trim())
      onClosed()
    } catch (e) {
      setError(thesisErrorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <FoldPanel title="Close this thesis">
      <PanelBody>
        <div className="p-[var(--panel-pad)] flex flex-col gap-2">
          {!armed ? (
            <Button tier="danger" onClick={() => setArmed(true)} className="w-fit">
              Close thesis
            </Button>
          ) : (
            <form
              className="flex flex-col gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                if (reason.trim()) void close()
              }}
            >
              <label className="field">
                <span className="label">Why it’s closed</span>
                <input value={reason} onChange={(e) => (setReason(e.target.value), setError(null))} maxLength={REASON_MAX} autoComplete="off" placeholder="Target reached" />
              </label>
              {error && (
                <p role="alert" className="m-0 text-sm text-red-text">
                  {error}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button tier="danger" type="submit" disabled={busy || !reason.trim()}>
                  Close thesis
                </Button>
                <Button tier="plain" type="button" disabled={busy} onClick={() => setArmed(false)}>
                  Cancel
                </Button>
                {!reason.trim() && <span className="text-xs text-text-secondary">Say why to close it.</span>}
              </div>
            </form>
          )}
        </div>
      </PanelBody>
    </FoldPanel>
  )
}
