import type { ComponentProps } from 'react'
import { oneOf, useSaved } from '../../../lib/saved'
import { Segmented } from '../Segmented'
import { FundingView, useFundingRange } from './FundingView'
import { MarketChart } from './MarketChart'

const VIEWS = [
  { value: 'price', label: 'Price' },
  { value: 'funding', label: 'Funding' },
] as const
type View = (typeof VIEWS)[number]['value']
const isView = oneOf(VIEWS.map((v) => v.value))

/** The chart on Trade: the candles, or what funding did. */
export function ChartPanel(props: Omit<ComponentProps<typeof MarketChart>, 'start' | 'menu'>) {
  const [view, setView] = useSaved<View>('chart.view', 'price', isView)
  const { range, picker } = useFundingRange()
  const views = <Segmented label="What the chart shows" options={VIEWS} value={view} onChange={setView} />
  if (view === 'price')
    return (
      <MarketChart
        {...props}
        start={
          <>
            <span className="max-lg:hidden">{views}</span>
            <span className="bar-gap max-lg:hidden" aria-hidden="true" />
          </>
        }
        menu={<div className="lg:hidden">{views}</div>}
      />
    )
  return (
    <>
      <div className="chart-toolbar">
        {views}
        <span className="bar-gap" aria-hidden="true" />
        {picker}
        <span className="ml-auto max-lg:hidden">
          <button type="button" className="app-nav-link" onClick={() => props.onFull(!props.full)}>
            {props.full ? 'Leave full screen' : 'Full screen'}
          </button>
        </span>
      </div>
      <FundingView coin={props.coin} range={range} />
    </>
  )
}
