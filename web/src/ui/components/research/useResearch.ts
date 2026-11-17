import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, errText, research } from '../../../lib/api'
import { generationError } from '../../../lib/research'
import type { ResearchFeed } from '../../../lib/types'

// GET /api/research when the screen mounts and again after a generation; never polled. An older server (404, or an
// answer without `enabled`) reads as "unavailable", which the panels say calmly.

export type ResearchAvail = 'loading' | 'ok' | 'unavailable' | 'error'
export type ResearchKind = 'note' | 'review'

export interface Research {
  feed: ResearchFeed | null
  avail: ResearchAvail
  error: string | null
  reload: () => Promise<void>
  /** A generation this tab asked for is running. */
  busy: Record<ResearchKind, boolean>
  /** Why the last generation this tab asked for didn't write anything. */
  message: Record<ResearchKind, string | null>
  generate: (kind: ResearchKind) => Promise<void>
}

export function useResearch(): Research {
  const [feed, setFeed] = useState<ResearchFeed | null>(null)
  const [avail, setAvail] = useState<ResearchAvail>('loading')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<Record<ResearchKind, boolean>>({ note: false, review: false })
  const [message, setMessage] = useState<Record<ResearchKind, string | null>>({ note: null, review: null })
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const reload = useCallback(async () => {
    try {
      const r = await research.get()
      if (!alive.current) return
      if (!r || typeof r.enabled !== 'boolean') {
        setAvail('unavailable')
        return
      }
      setFeed({ enabled: r.enabled, note: r.note ?? null, review: r.review ?? null, running: r.running ?? { note: false, review: false } })
      setAvail('ok')
      setError(null)
    } catch (e) {
      if (!alive.current) return
      if (e instanceof ApiError && (e.status === 404 || e.status === 405)) {
        setAvail('unavailable')
        return
      }
      setError(`Couldn’t read the research: ${errText(e)}`)
      setAvail((a) => (a === 'ok' ? 'ok' : 'error'))
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  const generate = useCallback(
    async (kind: ResearchKind) => {
      setBusy((b) => ({ ...b, [kind]: true }))
      setMessage((m) => ({ ...m, [kind]: null }))
      try {
        const r = kind === 'note' ? await research.note() : await research.review()
        if (!alive.current) return
        const fresh = kind === 'note' ? (r as { note?: ResearchFeed['note'] }).note : (r as { review?: ResearchFeed['review'] }).review
        if (fresh) setFeed((f) => (f ? { ...f, [kind]: fresh } : f))
      } catch (e) {
        if (!alive.current) return
        const status = e instanceof ApiError ? e.status : 0
        setMessage((m) => ({ ...m, [kind]: generationError(kind, status, e instanceof ApiError ? e.message : null) }))
      } finally {
        if (alive.current) {
          setBusy((b) => ({ ...b, [kind]: false }))
          // Read what the server holds now: the fresh one, or one another run wrote meanwhile.
          await reload()
        }
      }
    },
    [reload],
  )

  return { feed, avail, error, reload, busy, message, generate }
}
