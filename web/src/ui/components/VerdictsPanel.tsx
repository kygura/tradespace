import { useEffect, useState } from 'react'
import { DataTable, HowToRead, Panel, PanelBody, PanelHeader, Tag, type Column, type Term } from '.'
import { signalsApi, type VerdictGroup, type VerdictsView } from '../../lib/api'
import { pct, signClass } from '../../lib/num'

/** "liquidation_cascade" as words. */
const words = (id: string) => id.replace(/_/g, ' ')

/** The routine's verdicts and the raw signals, graded at read time. Read once when Today opens (it reads candles for
 * every coin); a failure or an empty record hides it. */
export function VerdictsPanel() {
  const [view, setView] = useState<VerdictsView | null>(null)
  useEffect(() => {
    let live = true
    signalsApi.verdicts().then((v) => live && setView(v), () => undefined)
    return () => {
      live = false
    }
  }, [])
  const s = view?.summary
  if (!view || !s || (!view.counts.verdicts && !view.counts.signals)) return null
  return (
    <Panel>
      <PanelHeader title="What came after each verdict">
        <Tag tone="gray">{view.days} days</Tag>
      </PanelHeader>
      <PanelBody>
        <DataTable columns={verdictCols('Verdict', true)} rows={s.byVerdict} rowKey={(x) => x.group} />
        <DataTable columns={verdictCols('Signal kind', false)} rows={s.byKind} rowKey={(x) => x.group} />
        <HowToRead className="px-[var(--panel-pad)] py-2 border-t border-border" terms={VERDICT_TERMS}>
          What the routine said and what price did next, from Hyperliquid 1h candles. Facts, not a verdict on the verdicts: a thin sample reads as thin.
        </HowToRead>
      </PanelBody>
    </Panel>
  )
}

const h24 = (x: VerdictGroup) => x.horizons.find((h) => h.horizon === '24h')!
const share = (x: number | null) => (x == null ? '—' : `${Math.round(x * 100)}%`)

function verdictCols(label: string, touches: boolean): Column<VerdictGroup>[] {
  const cols: Column<VerdictGroup>[] = [
    { key: 'group', label, priority: 1, render: (x) => <span className="font-medium text-text-primary">{words(x.group)}</span> },
    { key: 'n', label: 'Graded', priority: 1, align: 'right', render: (x) => (x.graded === x.n ? x.n : `${x.graded}/${x.n}`) },
    { key: 'hit', label: 'Right after a day', priority: 1, align: 'right', render: (x) => share(h24(x).abs.hitRate) },
    {
      key: 'btc',
      label: 'Against BTC',
      priority: 2,
      align: 'right',
      render: (x) => {
        const v = h24(x).vsBtc
        if (v.mean == null) return '—'
        const ci = v.ci95 ? ` (${pct(v.ci95[0] * 100, 1)} to ${pct(v.ci95[1] * 100, 1)})` : `, ${v.clusters} day${v.clusters === 1 ? '' : 's'}`
        return <span className={signClass(v.mean)}>{pct(v.mean * 100, 2)}<span className="text-text-muted">{ci}</span></span>
      },
    },
  ]
  if (touches) cols.push({ key: 'touch', label: 'Target or kill first', priority: 2, align: 'right', render: (x) => (x.touch ? `${x.touch.target} / ${x.touch.kill}${x.touch.open ? ` · ${x.touch.open} open` : ''}` : '—') })
  return cols
}

const VERDICT_TERMS: readonly Term[] = [
  ['Verdict', 'take, watch or pass, sent by the routine with the ack: a side, a kill level (where the idea is wrong) and a one-line reason. Graded from the ack on its own side, a pass too.'],
  ['Signal kind', 'every watch signal, answered or not, graded from its own time on the side its kind sets up (against a 2-sigma move, against the side paying funding, the flushed side after liquidations). Funding spreads and crowded narratives have no side and are counted only.'],
  ['Graded', 'graded at 24h over all; the rest are under 24 hours old or had no candles.'],
  ['Right after a day', 'share whose price 24 hours later was on the right side of the start.'],
  ['Against BTC', 'mean return minus BTC’s over the same 24 hours, each UTC day counted once; the 95% interval shows from 5 days, below that the day count.'],
  ['Target or kill first', 'which level the 1h candles touched first within 72 hours; the kill when one candle holds both.'],
]
