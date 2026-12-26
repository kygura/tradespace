// How far the edges between the panels on Trade may go: every panel stays usable and the chart keeps the most. Pure.
export type Sizes = { side?: number; dock?: number }
export const STEP = 16

export function fits(edge: keyof Sizes, to: number, page: { width: number; height: number }): number {
  const [least, most] = edge === 'side' ? [260, page.width * 0.4] : [96, page.height * 0.6]
  return Math.round(Math.max(least, Math.min(Math.max(least, most), to)))
}
