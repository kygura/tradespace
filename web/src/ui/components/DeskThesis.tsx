// The desk's two thesis documents, like propr-desk's THESIS.md split by timeframe: HTF (1d / 4h: bias, key levels,
// what flips it) and LTF (1h / 15m: today's plan and the levels in reach). The "tradespace events" routine rewrites
// them on its cadence; the desk reads them into every wake. Rendered from a small markdown subset (headings, tables,
// lists, paragraphs) as plain elements, never as HTML.
import type { ReactNode } from 'react'
import { framesApi, type FrameView } from '../../lib/api'
import { useVisiblePoll } from '../../lib/hooks'
import { ago } from '../../lib/num'
import { Badge } from './Badge'
import { EmptyBlock } from './state'
import { Panel, PanelBody, PanelHeader } from './Panel'

const cells = (row: string) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
const isRule = (row: string) => /^\|[\s|:-]+\|?$/.test(row.trim())

/** **bold** only; everything else stays text. */
function inline(s: string): ReactNode[] {
  return s.split(/(\*\*[^*]+\*\*)/g).map((p, i) => (p.startsWith('**') && p.endsWith('**') ? <strong key={i}>{p.slice(2, -2)}</strong> : p))
}

export function MarkdownLite({ text }: { text: string }) {
  const lines = text.split('\n')
  const out: ReactNode[] = []
  for (let i = 0; i < lines.length; ) {
    const l = lines[i]!
    if (!l.trim()) { i++; continue }
    const h = /^(#{1,4})\s+(.*)$/.exec(l)
    if (h) {
      out.push(<div key={i} role="heading" aria-level={h[1]!.length <= 2 ? 3 : 4} className={h[1]!.length <= 2 ? 'text-sm font-semibold text-text-primary mt-3 first:mt-0' : 'text-sm text-text-secondary mt-2'}>{inline(h[2]!)}</div>)
      i++
      continue
    }
    if (l.trim().startsWith('|')) {
      const rows: string[] = []
      while (i < lines.length && lines[i]!.trim().startsWith('|')) rows.push(lines[i++]!)
      const body = rows.filter((r) => !isRule(r))
      const [head, ...rest] = body
      out.push(
        <div key={`t${i}`} className="overflow-x-auto mt-1">
          <table className="text-sm w-full">
            {head && <thead><tr>{cells(head).map((c, j) => <th key={j} className="text-left text-text-secondary font-normal pr-3 pb-1">{inline(c)}</th>)}</tr></thead>}
            <tbody>{rest.map((r, k) => <tr key={k}>{cells(r).map((c, j) => <td key={j} className="pr-3 py-0.5 align-top text-text-primary">{inline(c)}</td>)}</tr>)}</tbody>
          </table>
        </div>,
      )
      continue
    }
    if (/^\s*[-*]\s+/.test(l)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) items.push(lines[i++]!.replace(/^\s*[-*]\s+/, ''))
      out.push(<ul key={`u${i}`} className="list-disc pl-5 text-sm text-text-primary">{items.map((x, k) => <li key={k}>{inline(x)}</li>)}</ul>)
      continue
    }
    out.push(<p key={i} className="text-sm text-text-primary mt-1">{inline(l)}</p>)
    i++
  }
  return <div className="flex flex-col gap-1">{out}</div>
}

function Frame({ f }: { f: FrameView }) {
  return (
    <Panel className="xl:col-span-6">
      <PanelHeader title={`Thesis · ${f.label}`}>
        {f.due && <Badge tone="amber">{f.doc ? 'Rewrite due' : 'Not written yet'}</Badge>}
        <span className="text-xs text-text-secondary">every {f.every}</span>
      </PanelHeader>
      <PanelBody className="p-[var(--panel-pad)]">
        {f.doc ? (
          <>
            <div className="text-xs text-text-secondary mb-2">Written {ago(f.doc.at)} · {f.doc.reason}</div>
            <MarkdownLite text={f.doc.markdown} />
          </>
        ) : (
          <EmptyBlock label="The routine writes this on its next run." />
        )}
      </PanelBody>
    </Panel>
  )
}

export function DeskThesis() {
  // Every 5m: the routine rewrites the documents at most every 15m or so, and an unchanged poll is a 304 (src/journal/etag.ts).
  const r = useVisiblePoll(() => framesApi.read(), 300_000)
  if (!r.data?.frames.length) return null
  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-[var(--gutter)] items-start">
      {r.data.frames.map((f) => <Frame key={f.frame} f={f} />)}
    </div>
  )
}
