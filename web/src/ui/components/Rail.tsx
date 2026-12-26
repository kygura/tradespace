import { px, usdCompact } from '../../lib/num'
import { railModel, type RailLevel } from '../../lib/rail'

/** Liquidation levels on a real price scale: at most five a side, the largest on each side in ink, the price as a line. */
export function Rail({ coin, now, levels }: { coin: string; now: number; levels: readonly RailLevel[] }) {
  const { rows, nowY } = railModel(levels, now)
  if (!rows.length) return null
  const said = `${coin} liquidation levels: ${rows.map((r) => `${px(r.price)} ${usdCompact(r.usd)}`).join(', ')}. Price ${px(now)}.`
  return (
    <div className="rail" role="img" aria-label={said}>
      {rows.map((r) => (
        <div key={r.price} className={`rail-lv ${r.big ? 'rail-lv--big' : ''}`} style={{ top: `${r.y * 100}%` }}>
          <span>{px(r.price)}</span>
          <span className="rail-bar">
            <i style={{ width: `${r.share * 48}%` }} />
            {usdCompact(r.usd)}
          </span>
        </div>
      ))}
      <div className="rail-now" style={{ top: `${nowY * 100}%` }}>
        <span>{px(now)}</span>
        <i />
      </div>
    </div>
  )
}
