import { describe, expect, test } from 'bun:test'
import { AGAIN_MS, BuildWatch, SOON_MS, Typed, filesIn, held, hold, holdFor, newerBuild, type Box } from './build'

const page = (js: string, css = 'a') => `<head><link rel="icon" href="/icons/icon-192.png" /><script type="module" crossorigin src="/assets/index-${js}.js"></script><link rel="stylesheet" crossorigin href="/assets/index-${css}.css"></head>`
const OLD = new Set([...filesIn(page('1')), '/icons/icon-192.png', '/assets/Goals-x.js'])

describe('telling a new build', () => {
  test('by its files, a change of styles alone too', () => {
    expect(newerBuild(page('1'), OLD)).toBeNull()
    expect(newerBuild(page('2'), OLD)).toBe('/assets/index-2.js /assets/index-a.css')
    expect(newerBuild(page('1', 'b'), OLD)).toContain('index-b.css')
  })
  test('a page with no built files is not one', () => {
    for (const html of ['', '<h1>Sign in</h1>', '<script type="module" src="/src/main.tsx"></script>']) expect(newerBuild(html, OLD)).toBeNull()
  })
})

function setup() {
  const x = { html: page('1') as string | null, idle: true, reloads: 0, t: 1_000_000, slow: 0, tried: null as { build: string; at: number } | null }
  const watch = new BuildWatch({
    read: async () => ((x.t += x.slow), x.html),
    running: () => OLD,
    idle: () => x.idle,
    reload: () => void x.reloads++,
    now: () => x.t,
    tried: { get: () => x.tried, set: (v) => void (x.tried = v) },
  })
  return { x, watch }
}

describe('moving to it', () => {
  test('noticing it reloads nothing; the next change of page does', async () => {
    const { x, watch } = setup()
    x.html = page('2')
    await watch.look()
    expect(x.reloads).toBe(0)
    expect(watch.move()).toBe(true)
    expect(x.reloads).toBe(1)
  })
  test('coming back does, unless the answer took so long that he is at work', async () => {
    const { x, watch } = setup()
    await watch.front()
    expect(x.reloads).toBe(0)
    x.html = page('2')
    x.slow = SOON_MS + 1
    await watch.front()
    expect(x.reloads).toBe(0)
    x.slow = 100
    await watch.front()
    expect(x.reloads).toBe(1)
  })
  test('never over something unfinished, and at the next moment after', async () => {
    const { x, watch } = setup()
    x.html = page('2')
    x.idle = false
    await watch.front()
    expect(watch.move()).toBe(false)
    expect(x.reloads).toBe(0)
    x.idle = true
    expect(watch.move()).toBe(true)
  })
  test('the old page served again doesn’t loop; another build doesn’t wait', async () => {
    const { x, watch } = setup()
    x.html = page('2')
    await watch.front()
    await watch.front()
    expect(watch.move()).toBe(false)
    expect(x.reloads).toBe(1)
    x.html = page('3')
    await watch.front()
    expect(x.reloads).toBe(2)
    x.t += AGAIN_MS
    expect(watch.move()).toBe(true)
  })
  test('a failed look keeps what it knew', async () => {
    const { x, watch } = setup()
    x.html = page('2')
    await watch.look()
    x.html = null
    await watch.look()
    expect(watch.move()).toBe(true)
  })
})

describe('what holds it', () => {
  test('until every hold is let go, once each', async () => {
    const a = hold()
    const b = hold()
    a()
    a()
    expect(held()).toBe(true)
    b()
    expect(held()).toBe(false)
    const work = holdFor(async () => {
      expect(held()).toBe(true)
      throw new Error('refused')
    })
    await expect(work).rejects.toThrow('refused')
    expect(held()).toBe(false)
  })
  test('a field he changed, until it is as it was or he left the page', () => {
    const t = new Typed()
    const el: Box = { value: '', isConnected: true }
    t.focus(el)
    expect(t.any).toBe(false)
    el.value = '64'
    t.input(el)
    // Leaving the field and coming back to it doesn't make "64" what it held.
    t.focus(el)
    expect(t.any).toBe(true)
    el.value = ''
    expect(t.any).toBe(false)
    el.value = '65'
    el.isConnected = false
    expect(t.any).toBe(true)
    t.moved()
    expect(t.any).toBe(false)
  })
  test('one still on the page after a change of coin, and a box ticked without focus', () => {
    const t = new Typed()
    const el: Box = { value: 'x', isConnected: true }
    t.input(el)
    t.moved()
    expect(t.any).toBe(true)
    const box: Box = { value: 'on', type: 'checkbox', checked: false, isConnected: true }
    const u = new Typed()
    u.focus(box)
    box.checked = true
    u.input(box)
    expect(u.any).toBe(true)
  })
})
