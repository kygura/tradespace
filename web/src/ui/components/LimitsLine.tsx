import type { ReactNode } from 'react'
import { Link, useLocation } from 'react-router'
import { Meter } from './Meter'
import { accountLine, nextReset } from '../../lib/accountLine'
import { useDesk } from '../../lib/desk'
import { ago, fmt, usd } from '../../lib/num'
import { ACCOUNTS } from '../../lib/places'
import { useMinuteNow } from './plan/useMinuteNow'

// LimitsLine: the account and what it can still lose, in one line under the menu. It counts every open stop as if it had
// filled, so nothing on it moves with the price: see lib/accountLine.ts.

/** An account that hasn't been read for over an hour: what it held then, and nothing that sounds like today. */
function OldLine({ button, balance, at, now }: { button: ReactNode; balance: number; at: string; now: number }) {
  return (
    <div className="app-strip app-strip--old">
      {button}
      <dl aria-label="Limits">
        <div>
          <dt>Balance then</dt>
          <dd>{usd(balance)}</dd>
        </div>
        <div>
          <dt>Read {ago(at, now)}</dt>
        </div>
        <div>
          <dt>What is left today isn’t known until it is read again.</dt>
        </div>
      </dl>
      <Link to={ACCOUNTS} className="app-nav-link">
        Accounts
      </Link>
    </div>
  )
}

export function LimitsLine({ account: button }: { account: ReactNode }) {
  const { pathname } = useLocation()
  const { state, account } = useDesk()
  const now = useMinuteNow()
  const here = pathname === ACCOUNTS
  // Accounts shows every figure in full, so there the line is only the account.
  if (!state || here) return <div className="app-strip">{button}</div>
  const a = accountLine(state, account, now)
  if (a.old) return <OldLine button={button} balance={a.balance} at={a.old} now={now} />
  const bare = a.noStop.length > 0
  const of = (x: number, max: number) => (max > 0 ? x / max : 0)
  return (
    <div className="app-strip">
      {button}
      <dl aria-label="Limits">
        <div>
          <dt>Balance</dt>
          <dd>{usd(a.balance)}</dd>
        </div>
        <div title="What can still be lost today if every open stop fills.">
          <dt>Left today</dt>
          <dd>
            <Meter tone={of(a.leftToday, a.dayLimit) < 0.34 ? 'warn' : 'up'} value={bare ? 0 : a.leftToday} max={a.dayLimit} label="Left to lose today" />
            {bare ? '—' : usd(a.leftToday)} <small>/ {usd(a.dayLimit)}</small>
          </dd>
        </div>
        <div title="Dollars above the firm’s floor if every open stop fills.">
          <dt>Above the floor</dt>
          <dd>
            <Meter tone={of(a.aboveFloor, a.floorRoom) < 0.34 ? 'warn' : 'up'} value={bare ? 0 : a.aboveFloor} max={a.floorRoom} label="Above the floor" />
            {bare ? '—' : usd(a.aboveFloor)}
          </dd>
        </div>
        <div title="What the open trades lose at their stops.">
          <dt>At risk now</dt>
          <dd className={bare ? 'text-red-text' : undefined}>
            {bare ? (
              `No stop: ${a.noStop.join(', ')}`
            ) : (
              <>
                <Meter tone="warn" value={a.riskPct} max={state.limits.openRisk} label="At risk now" />
                {fmt(a.riskPct)}% <small>/ {fmt(state.limits.openRisk)}%</small>
              </>
            )}
          </dd>
        </div>
        {a.target != null && (
          <div title="Closed profit still to make before the profit target.">
            <dt>To target</dt>
            <dd>
              <Meter tone="act" value={a.target} label="Progress to the profit target" />
              {usd(a.toTarget)} <small>/ {usd(a.targetUsd)}</small>
            </dd>
          </div>
        )}
        <div className="strip-end">
          <dt>Day starts again</dt>
          <dd>{nextReset(account, now)}</dd>
        </div>
      </dl>
      <Link to={ACCOUNTS} className="app-nav-link">
        Accounts
      </Link>
    </div>
  )
}
