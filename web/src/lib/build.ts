// An open page moves to a newly published site by itself (ui/components/NewBuild.tsx). It looks every few minutes and
// reloads only when he comes back to the page or changes page, and never over something unfinished: see `idle`.
import { useEffect } from 'react'

export const LOOK_MS = 5 * 60_000
/** Coming back only reloads this soon after: later he may be reading, or about to press something. */
export const SOON_MS = 5_000
/** One try per build in this long, should the old page be served again after the reload. */
export const AGAIN_MS = 10 * 60_000

/** The built files a page names. Their names change with what is in them. */
export const filesIn = (html: string): string[] => [...html.matchAll(/(?:src|href)="([^"]*\/assets\/[^"]+)"/g)].map((m) => m[1]!)

/** The build the published page names when this page doesn't run it, or null. A page without built files (an error, a
 * sign-in wall, the development server) says nothing. */
export function newerBuild(html: string, running: ReadonlySet<string>): string | null {
  const files = filesIn(html)
  return files.some((f) => !running.has(f)) ? files.join(' ') : null
}

export interface BuildDeps {
  /** The published page; null when it can't be read. */
  read: () => Promise<string | null>
  running: () => ReadonlySet<string>
  /** Nothing on the page would be lost. */
  idle: () => boolean
  reload: () => void
  now: () => number
  /** The build last reloaded for, kept across the reload. */
  tried: { get: () => { build: string; at: number } | null; set: (v: { build: string; at: number }) => void }
}

export class BuildWatch {
  private newer: string | null = null
  private looking: Promise<void> | null = null
  constructor(private readonly d: BuildDeps) {}

  look(): Promise<void> {
    return (this.looking ??= this.d
      .read()
      .then((html) => {
        if (html != null) this.newer = newerBuild(html, this.d.running())
      })
      .catch(() => {})
      .finally(() => (this.looking = null)))
  }

  /** He came back to the page. */
  async front(): Promise<void> {
    const since = this.d.now()
    await this.look()
    if (this.d.now() - since <= SOON_MS) this.move()
  }

  /** He changed page, or came back: the moments it may reload. */
  move(): boolean {
    const build = this.newer
    if (!build || !this.d.idle()) return false
    const last = this.d.tried.get()
    if (last?.build === build && this.d.now() - last.at < AGAIN_MS) return false
    this.d.tried.set({ build, at: this.d.now() })
    this.d.reload()
    return true
  }
}

// ---- What must not be lost ----

let holds = 0
/** Keeps the page from reloading until the returned function is called. */
export function hold(): () => void {
  holds++
  let on = true
  return () => {
    if (on) holds--
    on = false
  }
}
export const held = () => holds > 0

export async function holdFor<T>(work: () => Promise<T>): Promise<T> {
  const free = hold()
  try {
    return await work()
  } finally {
    free()
  }
}

/** Holds while `on`: an open ticket, a change not sent yet, something shown only once. */
export function useHold(on: boolean) {
  useEffect(() => (on ? hold() : undefined), [on])
}

/** A form field, as far as this file cares. */
export type Box = { value: string; checked?: boolean; type?: string; isConnected: boolean }
const valueOf = (el: Box) => (el.type === 'checkbox' || el.type === 'radio' ? String(!!el.checked) : el.value)

/** The fields he changed on this page. One set back to what it held no longer counts. One that left the page still does,
 * because the page may keep what was in it, until he goes to another page. */
export class Typed {
  private readonly before = new WeakMap<Box, string>()
  private readonly changed = new Set<Box>()

  /** The keyboard went to a field: this is what it held. */
  focus(el: Box) {
    if (!this.changed.has(el)) this.before.set(el, valueOf(el))
  }
  input(el: Box) {
    this.changed.add(el)
  }
  /** Another page: what went with the old one is gone already. */
  moved() {
    for (const el of this.changed) if (!el.isConnected) this.changed.delete(el)
  }
  get any(): boolean {
    return [...this.changed].some((el) => valueOf(el) !== this.before.get(el))
  }
}
