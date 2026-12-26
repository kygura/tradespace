import { Link } from 'react-router'
import { Meter } from './Meter'
import { Tag } from './Tag'
import { accountLine, modeWord } from '../../lib/accountLine'
import { useDesk } from '../../lib/desk'
import { useProposals } from '../../lib/proposals'
import { fmt, usd } from '../../lib/num'
import type { Account, AcctId } from '../../lib/types'

// AccountStrip: the account's limits under the menu on every page. Nothing on it moves with the price: see
// lib/accountLine.ts.

const STAGE: Record<Account['stage'], string> = { eval: 'Evaluation', passed: 'Passed', funded: 'Funded' }

export function AccountStrip() {
  const { state, account, setAccount } = useDesk()
  const proposals = useProposals()
  if (!state) return <div className="app-strip" aria-hidden="true" />
  const a = accountLine(state, account)
  const mode = modeWord(state, account, proposals.data?.modes)
  const waiting = proposals.data?.items.filter((p) => p.status === 'pending').length ?? 0
  const bare = a.noStop.length > 0
  return (
    <dl className="app-strip tabular m-0" aria-label="Account">
      <div className="strip-acct">
        <dt className="sr-only">Account</dt>
        <dd className="flex items-center gap-2">
          <select aria-label="Account" value={account} onChange={(e) => setAccount(e.target.value as AcctId)}>
            <option value="propr">Propr</option>
            <option value="breakout">Breakout</option>
          </select>
          <span className="strip-of text-text-secondary">{usd(a.size)}</span>
          <Tag className="strip-of" tone={state.accounts[account].stage === 'funded' ? 'green' : 'gray'}>{STAGE[state.accounts[account].stage]}</Tag>
          {mode && <Tag>{mode}</Tag>}
        </dd>
        {waiting > 0 && (
          <dd className="strip-phone">
            <Waiting n={waiting} />
          </dd>
        )}
      </div>
      <div className="strip-fig" title="What you can still lose today if every open stop fills.">
        <dt>Left today</dt>
        <dd>
          {bare ? '—' : usd(a.leftToday)}
          <span className="strip-of font-normal text-text-secondary"> / {usd(a.dayLimit)}</span>
        </dd>
      </div>
      <div className="strip-fig" title="Dollars above the firm’s floor if every open stop fills.">
        <dt>Above floor</dt>
        <dd>{bare ? '—' : usd(a.aboveFloor)}</dd>
      </div>
      <div className="strip-fig" title="What the open trades lose at their stops.">
        <dt>At risk</dt>
        <dd className={bare ? 'text-red-text' : undefined}>{bare ? `No stop: ${a.noStop.join(', ')}` : usd(a.atRisk)}</dd>
      </div>
      {a.target != null && (
        <div className="strip-fig" title="Closed profit against the profit target.">
          <dt>Target</dt>
          <dd className="flex items-center gap-2">
            <Meter value={a.target} label="Progress to the profit target" />
            {fmt(a.target * 100, 0)}%
          </dd>
        </div>
      )}
      {waiting > 0 && (
        <div className="strip-desk">
          <dt className="sr-only">Waiting for you</dt>
          <dd>
            <Waiting n={waiting} />
          </dd>
        </div>
      )}
    </dl>
  )
}

function Waiting({ n }: { n: number }) {
  return (
    <Link to="/today#waiting" className="strip-waiting">
      {n} order{n === 1 ? '' : 's'} to approve
    </Link>
  )
}
