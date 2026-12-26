// A calm notice while new entries rest after a loss: what is locked, how long is left, and the loss that started it.
// There is deliberately no way to lift it from here.
import { fmt, px, rMult, usdSigned, when } from '../../../lib/num'
import { timeLeft } from '../../../lib/position'
import type { Cooldown, Row } from '../../../lib/types'
import { Panel, PanelBody, PanelHeader } from '..'

function LossEntry({ row, id }: { row: Row | undefined; id: string }) {
  if (!row) return <p className="m-0 text-sm text-text-secondary">The journal entry for this loss ({id}) isn’t in the recent list.</p>
  return (
    <div className="flex flex-col gap-1 text-sm">
      <span className="tabular text-text-primary">
        {row.pair} {row.side} · entry {px(row.entry)} · stop {px(row.stop)} · exit {px(row.exit)} · {rMult(row.realized_r)}
        {row.pnl_usd != null ? ` · ${usdSigned(row.pnl_usd)}` : row.pnl_pct != null ? ` · ${fmt(row.pnl_pct)}%` : ''}
      </span>
      <span className="text-xs text-text-secondary">
        Closed {when(row.closed)}
        {row.note ? ` · ${row.note}` : ''}
      </span>
    </div>
  )
}

export function CooldownNotice({ cooldown, rows, now }: { cooldown: Cooldown | null | undefined; rows: Row[]; now: number }) {
  if (!cooldown) return null
  const byId = (id: string) => rows.find((r) => r.id === id)
  const dayLeft = cooldown.day ? timeLeft(cooldown.day.until, now) : null
  const coins = cooldown.coins.map((c) => ({ ...c, left: timeLeft(c.until, now) })).filter((c) => c.left != null)
  if (!dayLeft && !coins.length) return null
  return (
    <Panel>
      <PanelHeader title="Resting after a loss" />
      <PanelBody className="px-[var(--panel-pad)] py-2 flex flex-col gap-1">
      {dayLeft && cooldown.day && (
        <div className="flex flex-col gap-1">
          <p className="m-0 text-sm font-medium text-text-primary">Two stop-outs today. New entries rest on every coin until the daily reset, {dayLeft} from now.</p>
          {cooldown.day.tradeIds.map((id) => (
            <LossEntry key={id} id={id} row={byId(id)} />
          ))}
        </div>
      )}
      {coins.map((c) => (
        <div key={c.pair} className="flex flex-col gap-1">
          <p className="m-0 text-sm font-medium text-text-primary">
            New entries on {c.pair} rest for {c.left}.
          </p>
          <LossEntry id={c.tradeId} row={byId(c.tradeId)} />
        </div>
      ))}
        <p className="m-0 text-xs text-text-secondary">Plans can still be written and saved. They can be placed once the rest is over.</p>
      </PanelBody>
    </Panel>
  )
}
