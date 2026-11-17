// Calm desk acceptance (docs/calm-desk-spec.md §4, §5, Acceptance): scans every stylesheet and source file under
// web/src for motion and copy the spec forbids, and checks each theme's up/down palette is muted and readable.
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const MIN_MS = 300

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) return walk(p)
    return /\.(css|tsx|ts)$/.test(name) ? [p] : []
  })
}

const FILES = walk(ROOT).map((path) => ({ path, rel: relative(ROOT, path), isTest: /\.test\.tsx?$/.test(path), src: readFileSync(path, 'utf8') }))
const SOURCES = FILES.filter((f) => !f.isTest)

/** Source with comments blanked, so prose about the old motion doesn't count. */
function code(f: { path: string; src: string }): string {
  let s = f.src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
  if (!f.path.endsWith('.css')) s = s.replace(/^\s*\/\/.*$/gm, '')
  return s
}

const lineOf = (src: string, index: number) => src.slice(0, index).split('\n').length

/** Splits a value on top-level commas (not inside parentheses). */
function topLevelParts(v: string): string[] {
  const parts: string[] = []
  let depth = 0
  let cur = ''
  for (const ch of v) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) {
      parts.push(cur)
      cur = ''
    } else cur += ch
  }
  parts.push(cur)
  return parts
}

/** The first time in each comma part (the duration; a second one is the delay), in ms. */
function durationsMs(value: string): number[] {
  return topLevelParts(value).flatMap((part) => {
    const m = /(?:^|[\s(])(\d*\.?\d+)(ms|s)\b/.exec(part)
    return m ? [Number(m[1]) * (m[2] === 's' ? 1000 : 1)] : []
  })
}

interface Decl {
  file: string
  line: number
  prop: string
  value: string
}

/** transition/animation declarations: CSS properties, and inline-style keys in TS/TSX. */
function motionDecls(): Decl[] {
  const out: Decl[] = []
  for (const f of SOURCES) {
    const s = code(f)
    const re = f.path.endsWith('.css')
      ? /(?:^|[;{\s])((?:-webkit-)?(?:transition|animation)(?:-[a-z-]+)?)\s*:\s*([^;{}]*)/g
      : /\b((?:transition|animation)(?:[A-Z][A-Za-z]*)?)\s*:\s*(['"`])([^'"`]*)\2/g
    for (const m of s.matchAll(re)) {
      const value = f.path.endsWith('.css') ? m[2]! : m[3]!
      out.push({ file: f.rel, line: lineOf(s, m.index!), prop: m[1]!, value: value.trim() })
    }
  }
  return out
}

describe('calm motion', () => {
  const decls = motionDecls()

  test('the scan finds the desk’s own transitions (sanity)', () => {
    expect(decls.length).toBeGreaterThan(3)
  })

  test('no infinite animation anywhere', () => {
    const bad = decls.filter((d) => /\binfinite\b/i.test(d.value)).map((d) => `${d.file}:${d.line} ${d.prop}: ${d.value}`)
    for (const f of SOURCES) {
      const s = code(f)
      // Tailwind's looping utilities, and an iteration count set in JS.
      for (const m of s.matchAll(/\banimate-(spin|ping|pulse|bounce)\b|iterationCount\s*:\s*['"`]?infinite|iterations\s*:\s*Infinity/g)) bad.push(`${f.rel}:${lineOf(s, m.index!)} ${m[0]}`)
    }
    expect(bad).toEqual([])
  })

  test(`every transition and animation lasts ${MIN_MS} ms or more`, () => {
    const bad = decls
      .filter((d) => !/delay/i.test(d.prop))
      .filter((d) => durationsMs(d.value).some((ms) => ms > 0 && ms < MIN_MS))
      .map((d) => `${d.file}:${d.line} ${d.prop}: ${d.value}`)
    for (const f of SOURCES) {
      const s = code(f)
      for (const m of s.matchAll(/\bduration-(\d+)\b|\bduration-\[(\d*\.?\d+)(ms|s)\]/g)) {
        const ms = m[1] != null ? Number(m[1]) : Number(m[2]) * (m[3] === 's' ? 1000 : 1)
        if (ms > 0 && ms < MIN_MS) bad.push(`${f.rel}:${lineOf(s, m.index!)} ${m[0]}`)
      }
      for (const m of s.matchAll(/--default-transition-duration\s*:\s*([^;]+);/g)) {
        if (durationsMs(m[1]!).some((ms) => ms < MIN_MS)) bad.push(`${f.rel}:${lineOf(s, m.index!)} ${m[0]}`)
      }
    }
    expect(bad).toEqual([])
  })

  test('no keyframes named for flashing, blinking or pulsing', () => {
    const bad: string[] = []
    for (const f of SOURCES.filter((x) => x.path.endsWith('.css'))) {
      const s = code(f)
      for (const m of s.matchAll(/@keyframes\s+([\w-]+)/g)) if (/flash|blink|pulse/i.test(m[1]!)) bad.push(`${f.rel}:${lineOf(s, m.index!)} ${m[1]}`)
    }
    expect(bad).toEqual([])
  })

  test('reduced motion turns every animation and transition off', () => {
    const css = code(FILES.find((f) => f.rel === join('ui', 'index.css'))!)
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*{\s*\*,\s*\*::before,\s*\*::after\s*{[^}]*animation:\s*none\s*!important;[^}]*transition:\s*none\s*!important;/)
  })
})

describe('calm copy', () => {
  test('no urgency wording in the UI', () => {
    const bad: string[] = []
    for (const f of SOURCES) {
      for (const m of f.src.matchAll(/act now|don['’]t miss|\bhurry\b/gi)) bad.push(`${f.rel}:${lineOf(f.src, m.index!)} “${m[0]}”`)
    }
    expect(bad).toEqual([])
  })
})

// ---------- palette ----------

type RGBA = [number, number, number, number]

function parseColor(v: string): RGBA | null {
  const s = v.trim()
  const hex = /^#([0-9a-f]{6})$/i.exec(s)
  if (hex) {
    const n = parseInt(hex[1]!, 16)
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1]
  }
  const rgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(s)
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), rgb[4] == null ? 1 : Number(rgb[4])]
  return null
}

const lin = (c: number) => {
  const x = c / 255
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
}

function luminance([r, g, b]: RGBA): number {
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

/** Paints `top` (with its alpha) over the opaque `under`. */
function over(top: RGBA, under: RGBA): RGBA {
  const a = top[3]
  return [top[0] * a + under[0] * (1 - a), top[1] * a + under[1] * (1 - a), top[2] * a + under[2] * (1 - a), 1]
}

function contrast(a: RGBA, b: RGBA): number {
  const x = luminance(a)
  const y = luminance(b)
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

/** OKLCH chroma of the colour's own RGB (alpha ignored: a wash of a saturated hue still fails). */
function chroma([r, g, b]: RGBA): number {
  const [R, G, B] = [lin(r), lin(g), lin(b)]
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B)
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B)
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B)
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
  const Bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  return Math.hypot(A, Bb)
}

/** The `{ … }` body that follows `start` in `src`. */
function blockAfter(src: string, start: number): string {
  const open = src.indexOf('{', start)
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    if (src[i] === '}' && --depth === 0) return src.slice(open + 1, i)
  }
  throw new Error('unbalanced braces')
}

function tokens(body: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[m[1]!] = m[2]!.trim()
  return out
}

function readCss(rel: string): string {
  return code(FILES.find((f) => f.rel === rel)!)
}

/** Each look's tokens, layered like the cascade: base (Hyperion) < theme < theme's dark block. */
function palettes(): Record<string, Record<string, string>> {
  const base = readCss(join('ui', 'index.css'))
  const baseTokens = tokens(blockAfter(base, base.indexOf('@theme')))
  const theme = (id: string) => {
    const css = readCss(join('ui', 'themes', `${id}.css`))
    return { css, own: tokens(blockAfter(css, css.indexOf(`:root[data-theme='${id}']`))) }
  }
  const hd = theme('hyperdash')
  const xyz = theme('tradexyz')
  const desk = theme('desk')
  const darkAt = desk.css.indexOf('@media (prefers-color-scheme: dark)')
  const deskDark = tokens(blockAfter(desk.css, desk.css.indexOf(`:root[data-theme='desk']`, darkAt)))
  return {
    'base (no theme)': baseTokens,
    hyperdash: { ...baseTokens, ...hd.own },
    tradexyz: { ...baseTokens, ...xyz.own },
    'desk light': { ...baseTokens, ...desk.own },
    'desk dark': { ...baseTokens, ...desk.own, ...deskDark },
  }
}

const MUTED = /^--color-(green|red)|^--color-mom-(neg|pos)|^--color-drawdown/
const TEXT_ON_PANEL = ['--color-green', '--color-green-text', '--color-red', '--color-red-text']
const MAX_CHROMA = 0.1

describe('calm palette', () => {
  const all = palettes()

  for (const [name, t] of Object.entries(all)) {
    test(`${name}: up/down tones are muted (OKLCH chroma ≤ ${MAX_CHROMA})`, () => {
      const loud = Object.entries(t)
        .filter(([k]) => MUTED.test(k))
        .map(([k, v]) => ({ k, v, c: parseColor(v) }))
        .filter((x) => x.c && chroma(x.c) > MAX_CHROMA)
        .map((x) => `${x.k}: ${x.v} (chroma ${chroma(x.c!).toFixed(3)})`)
      expect(loud).toEqual([])
    })

    test(`${name}: up/down text clears 4.5:1 on the panel, and on its own tint`, () => {
      const panel = parseColor(t['--color-panel']!)!
      const low: string[] = []
      for (const k of TEXT_ON_PANEL) {
        const c = parseColor(t[k]!)!
        const r = contrast(c, panel)
        if (r < 4.5) low.push(`${k} ${t[k]} on panel ${r.toFixed(2)}`)
      }
      for (const side of ['green', 'red']) {
        const bg = over(parseColor(t[`--color-${side}-bg`]!)!, panel)
        const r = contrast(parseColor(t[`--color-${side}-text`]!)!, bg)
        if (r < 4.5) low.push(`--color-${side}-text on --color-${side}-bg ${r.toFixed(2)}`)
      }
      expect(low).toEqual([])
    })

    test(`${name}: no tick-flash tokens`, () => {
      expect(Object.keys(t).filter((k) => k.startsWith('--color-flash'))).toEqual([])
    })
  }
})
