// The two thesis documents at a glance: their first sentence or two, and the levels their first table names.

export interface Glance {
  read: string
  levels: { name: string; price: string }[]
}

const plain = (s: string) => s.replace(/\*\*([^*]+)\*\*/g, '$1').trim()

export function frameGlance(markdown: string, most = 3): Glance {
  const lines = markdown.split('\n').map((l) => l.trim())
  const para = lines.find((l) => l && !/^(#|\||[-*]\s)/.test(l)) ?? lines.find((l) => /^[-*]\s/.test(l)) ?? ''
  const read = plain(para.replace(/^[-*]\s+/, '')).replace(/^(read|bias|thesis|today)\s*[.:]\s*/i, '')
  const levels = lines
    .filter((l) => l.startsWith('|'))
    .map((l) => l.replace(/^\||\|$/g, '').split('|').map(plain))
    .flatMap(([name, price]) => (name && price && /^\$?[\d.,]+k?$/i.test(price) ? [{ name, price: /^\d{4,}$/.test(price) ? Number(price).toLocaleString('en-US') : price }] : []))
    .slice(0, most)
  return { read, levels }
}
