// The desk's shorthand in plain words. The routine writes its notes in it ("BIAS flat", "Risk ×0.56", "invalidation"),
// and Today and Find show them.
import { spaced } from './num'

/** "Size at 56% of normal". */
export const sizeWords = (scale: number): string => (scale === 1 ? 'Normal size' : scale === 0 ? 'No new trades' : `Size at ${Math.round(scale * 100)}% of normal`)

const SIDE: Record<string, string> = { flat: 'No side', neutral: 'No side', none: 'No side', long: 'Long', short: 'Short' }

/** Which way a note leans, when it says so. */
export function leanOf(text: string): 'long' | 'short' | null {
  const m = /\bbias\b[*:.\s-]*(long|short)\b/i.exec(text)
  return m ? (m[1]!.toLowerCase() as 'long' | 'short') : null
}

/** "Wrong below" for a long, "Wrong above" for a short, "Wrong past" when nobody says. */
export const wrongWords = (lean: 'long' | 'short' | null): string => (lean === 'long' ? 'Wrong below' : lean === 'short' ? 'Wrong above' : 'Wrong past')

const cased = (word: string, like: string) => (/^[A-Z]/.test(like) ? word : word[0]!.toLowerCase() + word.slice(1))

/** The shorthand in plain words, and the prices in it with their thousands apart. */
export function plainWords(text: string, lean: 'long' | 'short' | null = leanOf(text)): string {
  return spaced(text)
    .replace(/\bsize\s+(down|up)\b/gi, (all, way: string) => cased(way.toLowerCase() === 'down' ? 'Smaller size' : 'Bigger size', all))
    .replace(/\bbias\b\s*[:.-]?\s*(flat|neutral|none|long|short)\b/gi, (_, side: string) => SIDE[side.toLowerCase()]!)
    .replace(/\brisk\s*(?:×|x)\s*(\d*\.?\d+)/gi, (all, n: string) => cased(sizeWords(Number(n)), all))
    .replace(/\binvalid(?:ation|ated)?\s*(?:is|at)?\s*:?\s*(?:on )?(?:a )?(below|under|above|over)\b/gi, (all, way: string) => cased(`Wrong ${/below|under/i.test(way) ? 'below' : 'above'}`, all))
    .replace(/\binvalidation\b(?:\s*(?:is|at)\b)?(?:\s*:)?/gi, (all) => cased(wrongWords(lean), all))
}
