// Calm desk acceptance (docs/calm-desk-spec.md §4, §5, Acceptance): scans every stylesheet and source file under
// web/src for motion and copy the spec forbids, and checks the up/down colours are muted and all text is readable in light and dark.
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

const THEMES = ['hyperdash', 'tradexyz', 'muted'] as const
type ThemeName = (typeof THEMES)[number]

/** A theme's own values: HyperDash is written in index.css, the others in a file each. */
function themeTokens(theme: ThemeName): Record<string, string> {
  if (theme === 'hyperdash') {
    const css = readCss(join('ui', 'index.css'))
    return tokens(blockAfter(css, css.indexOf('@theme')))
  }
  const css = readCss(join('ui', 'themes', `${theme}.css`))
  return tokens(blockAfter(css, css.indexOf(`:root[data-theme='${theme}']`)))
}

/** A theme's colours in each scheme: every one is light-dark(light, dark) or the same in both. */
function palette(theme: ThemeName): Record<'light' | 'dark', Record<string, string>> {
  const pick = (i: 0 | 1) =>
    Object.fromEntries(
      Object.entries(themeTokens(theme)).map(([k, v]) => {
        const m = /^light-dark\((.*)\)$/.exec(v)
        return [k, m ? topLevelParts(m[1]!)[i]!.trim() : v]
      }),
    )
  return { light: pick(0), dark: pick(1) }
}

/** A colour as it looks on what is under it. */
const over = (c: RGBA, under: RGBA): RGBA => [0, 1, 2].map((i) => c[i]! * c[3] + under[i]! * (1 - c[3])).concat(1) as RGBA

const DIRECTION = /^--color-(green|red)|^--color-mom-(neg|pos)|^--color-drawdown|^--color-(on-)?(place-|plan-)?(long|short)|^--color-(level|tick)-/
/** Every colour text is written in, and every surface it is written on. */
const TEXT = ['--color-text-primary', '--color-text-muted', '--color-text-secondary', '--color-accent', '--color-green-text', '--color-red-text', '--color-amber', '--color-entry']
const SURFACES = ['--color-body', '--color-panel', '--color-canvas', '--color-elevated']
/** Text on a tint of its own, or on a filled button. */
const PAIRS = [
  ['--color-green-text', '--color-green-bg'],
  ['--color-red-text', '--color-red-bg'],
  ['--color-amber', '--color-amber-bg'],
  ['--color-accent', '--color-selected'],
  ['--color-text-primary', '--color-selected'],
  ['--color-text-muted', '--color-selected'],
  ['--color-text-secondary', '--color-selected'],
  ['--color-on-accent', '--color-accent'],
  ['--color-on-accent', '--color-accent-hover'],
  ['--color-body', '--color-text-primary'],
  ['--color-on-main', '--color-main'],
  ['--color-on-pick', '--color-pick'],
  ['--color-on-long', '--color-long'],
  ['--color-on-short', '--color-short'],
  ['--color-on-place-long', '--color-place-long'],
  ['--color-on-place-short', '--color-place-short'],
  ['--color-on-plan-long', '--color-plan-long'],
  ['--color-on-plan-short', '--color-plan-short'],
  ['--color-level-up', '--color-canvas'],
  ['--color-level-down', '--color-canvas'],
  ['--color-tick-up', '--color-body'],
  ['--color-tick-down', '--color-body'],
  ['--color-nav', '--color-body'],
  ['--color-nav', '--color-panel'],
]
/** Fills, never text: candles, bars and the place button. A shape needs 3:1. */
const FILLS = ['--color-green', '--color-red']
const DRAWN_ON = ['--color-body', '--color-canvas', '--color-panel']
/** Washes text is written on: a field, a button, a chip, a row. */
const WASHES = ['--color-well', '--color-btn', '--color-active', '--color-hover']
/** How loud each theme's green and red may be (docs/calm-desk-spec.md §4). Muted keeps the rule's first limit. */
const MAX_CHROMA: Record<ThemeName, number> = { hyperdash: 0.2, tradexyz: 0.2, muted: 0.1 }

describe('calm palette', () => {
  const all = THEMES.flatMap((theme) => Object.entries(palette(theme)).map(([scheme, t]) => ({ name: `${theme}, ${scheme}`, max: MAX_CHROMA[theme], t })))

  test('every theme gives every colour, so none shows through from another', () => {
    const names = (theme: ThemeName) =>
      Object.keys(themeTokens(theme))
        .filter((k) => k.startsWith('--color-'))
        .sort()
    for (const theme of THEMES) expect(names(theme)).toEqual(names('hyperdash'))
  })

  for (const { name, max, t } of all) {
    test(`${name}: up/down tones are no louder than its theme allows (OKLCH chroma ≤ ${max})`, () => {
      const loud = Object.entries(t)
        .filter(([k, v]) => DIRECTION.test(k) && !(k.includes('place-') && t['--color-place-long'] === t['--color-place-short'])) // one colour for both sides says no direction
        .map(([k, v]) => ({ k, v, c: parseColor(v) }))
        .filter((x) => x.c && chroma(x.c) > max)
        .map((x) => `${x.k}: ${x.v} (chroma ${chroma(x.c!).toFixed(3)})`)
      expect(loud).toEqual([])
    })

    test(`${name}: all text clears 4.5:1 on every surface it is written on`, () => {
      const low: string[] = []
      const check = (text: string, on: string) => {
        const r = contrast(parseColor(t[text]!)!, parseColor(t[on]!)!)
        if (r < 4.5) low.push(`${text} on ${on} ${r.toFixed(2)}`)
      }
      for (const text of TEXT) for (const on of SURFACES) check(text, on)
      for (const [text, on] of PAIRS) check(text!, on!)
      // An empty field's own word, and a figure's name on a button.
      const quiet = contrast(parseColor(t['--color-text-secondary']!)!, over(parseColor(t['--color-well']!)!, parseColor(t['--color-panel']!)!))
      if (quiet < 4.5) low.push(`--color-text-secondary on --color-well ${quiet.toFixed(2)}`)
      for (const wash of WASHES)
        for (const text of ['--color-text-primary', '--color-text-muted']) {
          const c = contrast(parseColor(t[text]!)!, over(parseColor(t[wash]!)!, parseColor(t['--color-panel']!)!))
          if (c < 4.5) low.push(`${text} on ${wash} ${c.toFixed(2)}`)
        }
      expect(low).toEqual([])
    })

    test(`${name}: the fills clear 3:1 on every surface`, () => {
      const low = FILLS.flatMap((f) => DRAWN_ON.filter((on) => contrast(parseColor(t[f]!)!, parseColor(t[on]!)!) < 3).map((on) => `${f} on ${on}`))
      expect(low).toEqual([])
    })

    test(`${name}: no tick-flash tokens`, () => {
      expect(Object.keys(t).filter((k) => k.startsWith('--color-flash'))).toEqual([])
    })
  }
})

// ---------- one system ----------

describe('one set of parts', () => {
  test('no component sets a colour, a size of text or capitals of its own', () => {
    const bad: string[] = []
    for (const f of SOURCES.filter((x) => x.rel.startsWith(join('ui', '')) && x.path.endsWith('.tsx'))) {
      const s = code(f)
      for (const m of s.matchAll(/\buppercase\b|\bfont-mono\b|\btracking-\w+|text-\[\d|(?:bg|text|border)-\[#|(?:color|background|fill|stroke)[:=]\s*["'`]#[0-9a-f]{3}/gi)) bad.push(`${f.rel}:${lineOf(s, m.index!)} ${m[0]}`)
    }
    expect(bad).toEqual([])
  })

  test('the stylesheet uses only the named sizes, and capitals only where a theme asks for them', () => {
    const css = code(FILES.find((f) => f.rel === join('ui', 'index.css'))!)
    const sizes = [...css.matchAll(/font-size:\s*(\d+)px/g)].map((m) => Number(m[1]))
    expect(sizes.filter((n) => n !== 16)).toEqual([])
    expect(css).not.toMatch(/text-transform:\s*uppercase/)
  })

  test('the fill tones are never written with', () => {
    const bad = SOURCES.filter((f) => /\btext-(green|red)(?![-\w])/.test(code(f))).map((f) => f.rel)
    expect(bad).toEqual([])
    expect(code(FILES.find((f) => f.rel === join('ui', 'index.css'))!)).not.toMatch(/(?<![-\w])color:\s*var\(--color-(green|red)\)/)
  })

  test('no component knows which theme is on', () => {
    const bad = SOURCES.filter((f) => f.rel.startsWith(join('ui', '')) && f.path.endsWith('.tsx') && !f.rel.endsWith('AccountMenu.tsx') && /useTheme|data-theme|'(hyperdash|tradexyz|muted)'/.test(code(f))).map((f) => f.rel)
    expect(bad).toEqual([])
    expect(readCss(join('ui', 'index.css'))).not.toMatch(/data-theme=/)
  })

  test('every colour token a class names exists', () => {
    const { light } = palette('hyperdash')
    const bad = new Set<string>()
    for (const f of SOURCES) for (const m of code(f).matchAll(/var\((--color-[\w-]+)|'(--color-[\w-]+)'/g)) if (!((m[1] ?? m[2])! in light)) bad.add(`${f.rel} ${m[1] ?? m[2]}`)
    expect([...bad]).toEqual([])
  })
})

// ---------- effects ----------

test('no effect hands back what a scroll returns: newer Chrome gives a promise, which React would call as the cleanup', () => {
  const bad = SOURCES.filter((f) => /use(?:Layout)?Effect\(\(\) => [^{\n]*\bscroll\w*\(/.test(code(f))).map((f) => f.rel)
  expect(bad).toEqual([])
})
