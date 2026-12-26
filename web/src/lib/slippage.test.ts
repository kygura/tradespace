import { expect, test } from 'bun:test'
import { crossing, take } from './slippage'

const book = { asks: [{ px: 100, sz: 1 }, { px: 101, sz: 1 }, { px: 102, sz: 2 }], bids: [{ px: 99, sz: 1 }, { px: 98, sz: 3 }] }

test('a long under the best ask and a short over the best bid wait', () => {
  expect(crossing('long', [{ price: 99.5, size: 1 }], 100)).toEqual([])
  expect(take('long', [{ price: 99.5, size: 1 }], book)).toBeNull()
  expect(take('short', [{ price: 99.5, size: 1 }], book)).toBeNull()
})
test('what crosses walks up the book, both ways, and never past its own price', () => {
  const l = take('long', [{ price: 101, size: 3 }], book)!
  expect(l).toMatchObject({ size: 2, avg: 100.5, usd: 1, thin: false })
  expect(l.pct).toBeCloseTo(0.5)
  const s = take('short', [{ price: 98, size: 2 }], book)!
  expect(s.avg).toBe(98.5)
  expect(s.pct).toBeCloseTo((0.5 / 99) * 100)
})
test('two orders don’t fill on the same offer, and a book too short says so', () => {
  expect(take('long', [{ price: 100, size: 1 }, { price: 101, size: 1 }], book)!.avg).toBe(100.5)
  expect(take('long', [{ price: 110, size: 9 }], book)).toMatchObject({ size: 4, thin: true })
})
