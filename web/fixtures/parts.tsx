// The shared parts with made-up numbers, at ?parts. Part of the fixtures copy only; the desk has no such page.
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../src/ui/index.css'
import { Button, ErrorBlock, Field, HowToRead, Meter, Notice, OpenRow, Panel, PanelBody, PanelHeader, PressButton, Rail, Segmented, SkeletonRows, Tag } from '../src/ui/components'
import { Said } from '../src/ui/components/Said'
import { initLook } from '../src/lib/look'
import { say } from '../src/lib/said'

const M = 1e6
const LEVELS = [
  { price: 53400, usd: 61 * M }, { price: 52100, usd: 118 * M }, { price: 51100, usd: 44 * M }, { price: 51080, usd: 9 * M },
  { price: 48400, usd: 52 * M }, { price: 47400, usd: 84 * M }, { price: 46200, usd: 139 * M }, { price: 45350, usd: 38 * M },
]
const after = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function Parts() {
  const [side, setSide] = useState<'long' | 'short'>('long')
  return (
    <main className="max-w-[1100px] mx-auto p-[var(--gutter)] grid gap-4 md:grid-cols-2 items-start">
      <h1 className="page-title md:col-span-2">Shared parts</h1>
      <Panel>
        <PanelHeader title="Buttons and choices">
          <Tag tone="amber">Waiting</Tag>
        </PanelHeader>
        <PanelBody className="p-[var(--panel-pad)] flex flex-col gap-4">
          <div className="flex flex-wrap gap-2">
            <Button tier="primary">Place plan</Button>
            <Button>Save plan</Button>
            <Button tier="quiet">Show it</Button>
            <Button disabled>Not yet</Button>
          </div>
          <PressButton waiting="Placing…" onPress={() => after(1500).then(() => 'Not placed. The stop is above the entry.')}>
            Refused by the desk
          </PressButton>
          <PressButton waiting="Placing…" recheck={() => say('Read again')} onPress={() => after(14_000)}>
            No answer for a while
          </PressButton>
          <PressButton tier="danger" waiting="Deleting…" confirm={{ ask: 'Delete the BTC long plan?', go: 'Delete plan' }} onPress={() => after(600).then(() => say('Plan deleted'))}>
            Delete
          </PressButton>
          <Segmented label="Side" value={side} onChange={setSide} options={[{ value: 'long', label: 'Long', tone: 'green' }, { value: 'short', label: 'Short', tone: 'red' }]} />
          <div className="field-grid">
            <Field label="Entry" note="0.4% under the price">
              <input defaultValue="48,900" inputMode="decimal" />
            </Field>
            <Field label="Stop" error="On a long the stop goes below the entry.">
              <input defaultValue="49,100" inputMode="decimal" />
            </Field>
          </div>
          <div className="flex flex-wrap gap-2">
            <Tag>Draft</Tag>
            <Tag tone="green">Long</Tag>
            <Tag tone="red">Short</Tag>
            <Tag tone="amber">Late</Tag>
          </div>
          <Meter label="Left today" value={0.81} />
        </PanelBody>
      </Panel>
      <Panel>
        <PanelHeader title="Bitcoin liquidation levels" />
        <PanelBody className="px-[var(--panel-pad)]">
          <Rail coin="BTC" now={48960} levels={LEVELS} />
          <HowToRead terms={[['Bar', 'how many dollars would be liquidated there.']]}>Where leveraged positions would be closed by the venue.</HowToRead>
        </PanelBody>
      </Panel>
      <Panel>
        <PanelHeader title="Rows that open" />
        <PanelBody>
          <OpenRow head={<><b>BTC</b> <span className="text-green-text">Long</span></>} figures={['48,900', '2.1R']} defaultOpen>
            <p className="mt-0 text-text-muted">Stop 47,900, first target 50,400, 0.125 BTC, $125 at risk.</p>
            <Button>Write a plan</Button>
          </OpenRow>
          <OpenRow head={<><b>ETH</b> <span className="text-red-text">Short</span></>} figures={['1,638', '2.3R']}>
            <p className="m-0 text-text-muted">Stop 1,672.</p>
          </OpenRow>
        </PanelBody>
      </Panel>
      <Panel>
        <PanelHeader title="Loading, old, failed" />
        <PanelBody>
          <ErrorBlock since={Date.now() - 180_000} message="The desk didn’t answer. Trying again in a few seconds." onRetry={() => {}} />
          <SkeletonRows />
          <ErrorBlock message="Hyperliquid didn’t answer." onRetry={() => {}} />
          <Notice>Practice mode is on, so nothing is sent.</Notice>
        </PanelBody>
      </Panel>
      <Said />
    </main>
  )
}

initLook()
createRoot(document.getElementById('root')!).render(<Parts />)
