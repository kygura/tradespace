// The desk's client state: the session, /api/state (polled once a minute while the tab is visible, never while
// hidden) and /api/today (read when Today opens, at most every 5 minutes, or on Refresh). Every write returns the new
// state, which replaces this one; nothing is re-fetched after a write.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, ApiError, errText, setSignedOutHandler } from './api'
import type { AcctId, DeskState, Side, TodayFeed } from './types'

export type Session = 'checking' | 'in' | 'out' | 'unreachable'

/** A plan handed to the Journal's plan form from another screen ("Write a plan"). Sizes may be blank. */
export interface PlanHandoff {
  account: AcctId
  pair: string
  side: Side
  ladder: { price: number; size: number | null }[]
  stop: number | null
  target: number | null
  note?: string
  n: number
}

interface Desk {
  session: Session
  /** Why the API couldn't be reached, in the server's words when it answered. */
  sessionError: string | null
  passwordRequired: boolean
  state: DeskState | null
  stateError: string | null
  setState: (s: DeskState) => void
  refresh: () => Promise<void>
  /** Bumps on every state refresh from the server, so the plan form can re-check what's on screen. */
  refreshCount: number
  today: TodayFeed | null
  todayError: string | null
  todayLoading: boolean
  loadToday: (force?: boolean) => void
  setTodaySettings: (s: TodayFeed['settings']) => void
  handoff: PlanHandoff | null
  writePlan: (d: Omit<PlanHandoff, 'n'>) => void
  signedIn: () => void
  signOut: () => Promise<void>
  retrySession: () => void
}

const Ctx = createContext<Desk | null>(null)

export function useDesk(): Desk {
  const d = useContext(Ctx)
  if (!d) throw new Error('useDesk outside DeskProvider')
  return d
}

const STATE_POLL_MS = 60_000
const TODAY_MAX_AGE_MS = 5 * 60_000

export function DeskProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session>('checking')
  const [sessionError, setSessionError] = useState<string | null>(null)
  const [passwordRequired, setPasswordRequired] = useState(true)
  const [state, setStateRaw] = useState<DeskState | null>(null)
  const [stateError, setStateError] = useState<string | null>(null)
  const [refreshCount, setRefreshCount] = useState(0)
  const [today, setToday] = useState<TodayFeed | null>(null)
  const [todayError, setTodayError] = useState<string | null>(null)
  const [todayLoading, setTodayLoading] = useState(false)
  const [handoff, setHandoff] = useState<PlanHandoff | null>(null)
  const todayAt = useRef(0)
  const todayBusy = useRef(false)

  const checkSession = useCallback(() => {
    setSession('checking')
    api<{ authed: boolean; passwordRequired: boolean }>('/api/session').then(
      (s) => {
        setPasswordRequired(s.passwordRequired)
        setSession(s.authed ? 'in' : 'out')
      },
      (e: unknown) => {
        setSessionError(e instanceof ApiError && e.status > 0 ? e.message : null)
        setSession('unreachable')
      },
    )
  }, [])

  useEffect(() => {
    setSignedOutHandler(() => {
      setSession('out')
      setStateRaw(null)
    })
    checkSession()
    return () => setSignedOutHandler(null)
  }, [checkSession])

  const setState = useCallback((s: DeskState) => {
    setStateRaw(s)
    setStateError(null)
  }, [])

  const refresh = useCallback(async () => {
    try {
      setState(await api<DeskState>('/api/state'))
      setRefreshCount((n) => n + 1)
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) setStateError(errText(e))
    }
  }, [setState])

  // Once a minute while the page is in front; at once when it comes back.
  useEffect(() => {
    if (session !== 'in') return
    void refresh()
    const timer = setInterval(() => document.visibilityState === 'visible' && void refresh(), STATE_POLL_MS)
    const onVis = () => document.visibilityState === 'visible' && void refresh()
    document.addEventListener('visibilitychange', onVis)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [session, refresh])

  const loadToday = useCallback((force = false) => {
    if (todayBusy.current || (!force && Date.now() - todayAt.current < TODAY_MAX_AGE_MS)) return
    todayBusy.current = true
    todayAt.current = Date.now()
    setTodayLoading(true)
    api<TodayFeed>('/api/today')
      .then(
        (t) => {
          setToday(t)
          setTodayError(null)
        },
        (e: unknown) => setTodayError(errText(e)),
      )
      .finally(() => {
        todayBusy.current = false
        setTodayLoading(false)
      })
  }, [])

  const value = useMemo<Desk>(
    () => ({
      session,
      sessionError,
      passwordRequired,
      state,
      stateError,
      setState,
      refresh,
      refreshCount,
      today,
      todayError,
      todayLoading,
      loadToday,
      setTodaySettings: (settings) => setToday((t) => ({ runs: t?.runs ?? [], source: t?.source ?? 'none', settings })),
      handoff,
      writePlan: (d) => setHandoff((h) => ({ ...d, n: (h?.n ?? 0) + 1 })),
      signedIn: () => setSession('in'),
      signOut: async () => {
        await api('/api/logout', { method: 'POST' }).catch(() => {})
        setStateRaw(null)
        setToday(null)
        todayAt.current = 0
        // With no password set the server lets everyone in, so there is nothing to sign out of.
        checkSession()
      },
      retrySession: checkSession,
    }),
    [session, sessionError, passwordRequired, state, stateError, setState, refresh, refreshCount, today, todayError, todayLoading, loadToday, handoff, checkSession],
  )

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}
