// The levels he watches on Path odds. The server reads "BTC:58500,66000;ETH:1500"; on the page they are written
// "BTC 58500, 66000; ETH 1500".

/** What he typed, the way the server reads it. A part with no coin or no price is left out. */
export function toLevels(text: string): string {
  return text
    .split(/[;\n]/)
    .map((part) => {
      const coin = part.match(/[A-Za-z][A-Za-z0-9]*/)?.[0]?.toUpperCase()
      if (!coin) return ''
      // "66,000" is one price; "58500, 66000" and "58500 66000" are two.
      const rest = part.slice(part.search(/[A-Za-z]/) + coin.length).replace(/(\d),(?=\d{3}(?!\d))/g, '$1')
      const prices = (rest.match(/\d+(?:\.\d+)?/g) ?? []).filter((n) => Number(n) > 0)
      return prices.length ? `${coin}:${prices.join(',')}` : ''
    })
    .filter(Boolean)
    .join(';')
}

export const fromLevels = (saved: string): string => saved.replace(/:/g, ' ').replace(/,/g, ', ').replace(/;/g, '; ')
