// What Copy on the levels panel puts on the clipboard: the market and the levels as plain text, for pasting into a chat.
// It is built from market data and the draft's prices alone, so no account, balance or key can end up in it. Pure.
import type { ChartLevelsView, PriceLevel } from './chart-levels'
import { fundingAprPct, type Market } from './hl'
import { nameOf } from './markets'
import { fmtUtcStamp, pct, px, usdCompact } from './num'

const NAME: Partial<Record<PriceLevel['kind'], string>> = { entry: 'Entry', stop: 'Stop', target: 'Target', tp: 'Target' }

export function marketText(x: { coin: string; market: Market | null; view: ChartLevelsView | null; draft: readonly PriceLevel[]; now: number }): string {
  const { coin, market: m, view, draft } = x
  const out = [`${nameOf(coin)} ${m ? px(m.px) : 'price not read'}, ${fmtUtcStamp(new Date(x.now).toISOString())}`]
  if (m) out.push(`24 h ${pct(m.changePct)}, funding ${pct(fundingAprPct(m.funding), 1)} a year, open interest ${usdCompact(m.oiUsd)}`)
  const levels = (view?.levels ?? []).filter((l) => l.kind === 'liq' || l.kind === 'stops').sort((a, b) => b.price - a.price)
  if (levels.length) {
    out.push('', 'Levels')
    for (const l of levels) out.push(`${px(l.price)}  ${l.tag === 'estimated' ? 'about ' : ''}${usdCompact(l.sizeUsd)} ${l.kind === 'liq' ? `${l.side} liquidations` : `${l.side} stops`}${m ? `, ${pct((l.price / m.px - 1) * 100, 1)}` : ''}`)
  }
  const mine = draft.filter((l) => NAME[l.kind])
  if (mine.length) out.push('', 'Draft', ...mine.map((l) => `${NAME[l.kind]} ${px(l.price)}`))
  return out.join('\n')
}
