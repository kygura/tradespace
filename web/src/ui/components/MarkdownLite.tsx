// The views are markdown (src/desk/frames.ts). Drawn from a small part of it (headings, tables, lists, paragraphs) as plain
// elements, never as HTML.
import type { ReactNode } from 'react'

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
            <tbody>{rest.map((r, k) => <tr key={k}>{cells(r).map((c, j) => <td key={j} className="pr-3 py-1 align-top text-text-primary">{inline(c)}</td>)}</tr>)}</tbody>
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
