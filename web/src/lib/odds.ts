// The levels he watches on Path odds. The server reads "COIN:price,price;COIN:price"; on the page they are
// written "COIN price, price; COIN price".

/** What he typed, the way the server reads it. A part with no coin or no price is left out. */
export function toLevels(text: string): string {
  return text
    .split(/[;\n]/)
    .map((part) => {
      const coin = part.match(/[A-Za-z][A-Za-z0-9]*/)?.[0]?.toUpperCase()
      if (!coin) return ''
      // "1,000" is one price; "1000, 2000" and "1000 2000" are two.
      const rest = part.slice(part.search(/[A-Za-z]/) + coin.length).replace(/(\d),(?=\d{3}(?!\d))/g, '$1')
      const prices = (rest.match(/\d+(?:\.\d+)?/g) ?? []).filter((n) => Number(n) > 0)
      return prices.length ? `${coin}:${prices.join(',')}` : ''
    })
    .filter(Boolean)
    .join(';')
}

export const fromLevels = (saved: string): string => saved.replace(/:/g, ' ').replace(/,/g, ', ').replace(/;/g, '; ')

/** Moves label heights (ascending or not) at least `gap` apart inside [min, max], keeping their order and staying near their own. */
export function apart(ys: readonly number[], gap: number, min: number, max: number): number[] {
  const order = ys.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y)
  let at = min - gap
  for (const o of order) at = o.y = Math.max(o.y, at + gap)
  at = max + gap
  for (const o of order.reverse()) at = o.y = Math.min(o.y, at - gap)
  const out: number[] = []
  for (const o of order) out[o.i] = o.y
  return out
}
