import { useEffect, useMemo } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { ErrorBlock, PageContainer, Panel, PanelHeader, SetupsLog } from '../components'
import { api, levelsApi, type ProprProposal } from '../../lib/api'
import { Approvals } from '../components/Approvals'
import { Briefing } from '../components/Briefing'
import { WhileDown } from '../components/Down'
import { LevelsBook } from '../components/trade/LevelsBook'
import { useMinuteNow } from '../components/plan/useMinuteNow'
import { resetAt } from '../../lib/accountLine'
import { useCoins } from '../../lib/coins'
import { headlinesOn, releases, type BriefingFeed } from '../../lib/coming'
import { useDesk } from '../../lib/desk'
import type { Market } from '../../lib/hl'
import { useVisiblePoll } from '../../lib/hooks'
import { useMarkets } from '../../lib/live'
import { ago, clock, weekday } from '../../lib/num'
import { useProposals } from '../../lib/proposals'
import { tradePath } from '../../lib/trade'

// Today: the read of the market, his coins, the levels, the setups that are live, what waits for him and what comes
// next. A level or a setup pressed opens Trade with it in the ticket. Nothing is saved or sent until he does it there.

/** One coin's liquidation and stop levels, as on Trade. */
function CoinLevels({ coin, market }: { coin: string; market: Market | null }) {
  const navigate = useNavigate()
  const q = useVisiblePoll(() => levelsApi.get(coin), 300_000, [coin])
  const at = q.data?.liq?.at
  // Read, and nothing measured: no panel for that.
  if (q.data && !q.data.levels.some((l) => l.kind === 'liq' || l.kind === 'stops')) return null
  return (
    <Panel>
      <PanelHeader title={`${coin} liquidations`}>
        {at && <span className={Date.now() - Date.parse(at) > 60 * 60_000 ? 'text-amber' : 'text-text-secondary'}>{ago(at)}</span>}
      </PanelHeader>
      <LevelsBook coin={coin} view={q} mark={market?.px ?? null} change={market?.changePct ?? null} onPrice={(price) => navigate(tradePath(coin), { state: { ticket: true, price } })} />
    </Panel>
  )
}

export function Today() {
  const { state, stateAt, stateError, stateRetrying, refresh, loadToday } = useDesk()
  const { hash } = useLocation()
  const markets = useMarkets()
  const proposals = useProposals()
  useEffect(() => {
    loadToday()
  }, [loadToday])

  const pending = (proposals.data?.items ?? []).filter((p) => p.status === 'pending')
  const waits = pending.length > 0
  useEffect(() => {
    if (hash === '#waiting' && waits) document.getElementById('waiting')?.scrollIntoView({ block: 'center' })
  }, [hash, waits])

  const market = (c: string) => markets.data?.find((m) => m.coin === c) ?? null
  return (
    <PageContainer title="Today" quiet>
      {state && stateError && <ErrorBlock since={stateAt} message={stateRetrying ? 'The desk didn’t answer. Trying again in a few seconds.' : stateError} onRetry={() => void refresh()} />}
      <WhileDown>
      <div className="today">
        <Briefing />
        <div className="today-levels">
          <CoinLevels coin="BTC" market={market('BTC')} />
          <CoinLevels coin="ETH" market={market('ETH')} />
        </div>
        <SetupsLog title="Live setups" take />
        <div id="waiting" className={waits ? 'today-wait' : undefined}>
          <Approvals data={proposals.data} error={proposals.error} onChange={proposals.refetch} hideEmpty />
        </div>
        <ComingUp pending={pending} />
      </div>
      </WhileDown>
    </PageContainer>
  )
}

/** "Today 14:30", "Tomorrow 01:00", or the day and the time. */
const soon = (iso: string, now: number, about = false) => {
  const d = new Date(iso)
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 86_400_000)
  const time = clock(d.getTime())
  return `${days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : weekday(iso)}${about ? ', about' : ''} ${time}`
}

/** What happens next: the big releases, what the desk already knows, and the latest news on his markets. */
function ComingUp({ pending }: { pending: ProprProposal[] }) {
  const { state, account } = useDesk()
  const { coins } = useCoins()
  const now = useMinuteNow()
  const feed = useVisiblePoll(() => api<BriefingFeed>('/api/public/briefing'), 600_000)
  const big = useMemo(() => (feed.data ? releases(feed.data, now) : []), [feed.data, now])
  const news = useMemo(() => (feed.data ? headlinesOn(feed.data, coins) : []), [feed.data, coins])
  const desk = [
    ...pending.map((p) => ({ at: Date.parse(p.expires), when: soon(p.expires, now), what: `The ${p.coin} ${p.side} order runs out` })),
    ...(state?.cooldown?.day ? [{ at: Date.parse(state.cooldown.day.until), when: soon(state.cooldown.day.until, now), what: 'New entries open again' }] : []),
    ...(state?.cooldown?.coins ?? []).map((c) => ({ at: Date.parse(c.until), when: soon(c.until, now), what: `${c.pair} entries open again` })),
    { at: resetAt(account, now), when: soon(new Date(resetAt(account, now)).toISOString(), now), what: 'The trading day starts again' },
    ...(state?.theses ?? []).flatMap((t) => (t.review_by ? [{ at: Date.parse(t.review_by), when: weekday(t.review_by), what: `Review the ${t.coin} thesis` }] : [])),
  ]
    .filter((x) => x.at > now)
    .sort((a, b) => a.at - b.at)
    .slice(0, 3)
  const rows = [...desk, ...big.map((e) => ({ at: e.at, when: soon(new Date(e.at).toISOString(), now, e.about), what: e.what }))].sort((a, b) => a.at - b.at)
  return (
    <Panel>
      <PanelHeader title="Coming up" />
      <dl className="coming">
        {rows.map((x) => (
          <div key={`${x.what} ${x.at}`}>
            <dt>{x.when}</dt>
            <dd>{x.what}</dd>
          </div>
        ))}
      </dl>
      {feed.data && !big.length && <p className="coming-note">No big release in the next 7 days.</p>}
      {!feed.data && feed.error && <p className="coming-note">The release dates and headlines couldn’t be read.</p>}
      {news.length > 0 && (
        <ul className="news" aria-label="Latest on your markets">
          {news.map((h) => (
            <li key={h.title}>
              {h.link ? (
                <a href={h.link} target="_blank" rel="noreferrer">
                  {h.title}
                </a>
              ) : (
                <span>{h.title}</span>
              )}
              <small>
                {h.source}, {ago(h.at)}
              </small>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  )
}
