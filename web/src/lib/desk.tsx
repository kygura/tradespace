// The desk's client state: the session, /api/state (polled once a minute while the tab is visible, never while
// hidden; every 15 s while a plan's research runs, for at most 25 minutes) and /api/today (from when a page
// first asks for it, read again with the state once it is 5 minutes old, or on Read again). Every write returns the new state, which replaces this one; nothing is
// re-fetched after a write, except after plan research, which may answer without one.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, ApiError, errText, plans as plansApi, setSignedOutHandler } from './api'
import { anyResearchRunning, planResearchError, RESEARCH_POLL_MS, shouldPollResearch } from './research'
import { openAccounts } from './accountLine'
import { SLOW_MS } from './connection'
import { oneOf, useSaved } from './saved'
import { ScanReads } from './today'
import type { AcctId, DeskState, Side, TodayFeed } from './types'

export type Session = 'checking' | 'in' | 'out' | 'unreachable'

/** A plan handed to the ticket on Trade from another screen ("Write a ticket"). Sizes may be blank. */
export interface PlanHandoff {
  account: AcctId
  pair: string
  side: Side
  ladder: { price: number | null; size: number | null }[]
  stop: number | null
  target: number | null
  /** It was asked for as post-only. */
  postOnly?: boolean
  note?: string
  n: number
}

interface Desk {
  session: Session
  /** Why the desk couldn't be reached, when it answered at all. */
  sessionError: string | null
  passwordRequired: boolean
  state: DeskState | null
  stateError: string | null
  /** When the state on screen was read; null before the first good read. */
  stateAt: number | null
  /** The last read of the state failed and another one is due in a few seconds. */
  stateRetrying: boolean
  /** A read of the state is taking long. */
  stateSlow: boolean
  setState: (s: DeskState) => void
  refresh: () => Promise<void>
  /** Bumps on every state refresh from the server, so the plan form can re-check what's on screen. */
  refreshCount: number
  today: TodayFeed | null
  todayError: string | null
  todayLoading: boolean
  loadToday: (force?: boolean) => void
  setTodaySettings: (s: TodayFeed['settings']) => void
  /** The account the strip shows and the ticket opens on. */
  account: AcctId
  setAccount: (a: AcctId) => void
  handoff: PlanHandoff | null
  writePlan: (d: Omit<PlanHandoff, 'n'>) => void
  signedIn: () => void
  signOut: () => Promise<void>
  retrySession: () => void
  /** Asks the server to research a saved plan (docs/research-spec.md). Fire and forget: never awaited by a save. */
  researchPlan: (planId: string) => void
  /** Plans this tab asked to research and hasn't heard back on. */
  researchPending: Record<string, true>
  /** Why this tab's ask didn't start, per plan (an older server, research off). */
  researchMessage: Record<string, string>
}

const Ctx = createContext<Desk | null>(null)

export function useDesk(): Desk {
  const d = useContext(Ctx)
  if (!d) throw new Error('useDesk outside DeskProvider')
  return d
}

const STATE_POLL_MS = 60_000
/** After a failed read of the state, how long until the next tries; after those the minute poll carries on alone. */
export const STATE_RETRY_MS = [2_000, 5_000, 15_000] as const

export function DeskProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session>('checking')
  const [sessionError, setSessionError] = useState<string | null>(null)
  const [passwordRequired, setPasswordRequired] = useState(true)
  const [state, setStateRaw] = useState<DeskState | null>(null)
  const [stateError, setStateError] = useState<string | null>(null)
  const [stateAt, setStateAt] = useState<number | null>(null)
  const [stateRetrying, setStateRetrying] = useState(false)
  const [stateSlow, setStateSlow] = useState(false)
  const reading = useRef(0)
  const [refreshCount, setRefreshCount] = useState(0)
  const [today, setToday] = useState<TodayFeed | null>(null)
  const [todayError, setTodayError] = useState<string | null>(null)
  const [todayLoading, setTodayLoading] = useState(false)
  const [picked, setAccount] = useSaved<AcctId>('account', 'propr', oneOf(['propr', 'breakout']))
  const [handoff, setHandoff] = useState<PlanHandoff | null>(null)
  const [researchPending, setResearchPending] = useState<Record<string, true>>({})
  const [researchMessage, setResearchMessage] = useState<Record<string, string>>({})
  const [pollEpoch, setPollEpoch] = useState(0)
  const pollSince = useRef<number | null>(null)
  const [scan] = useState(() => new ScanReads())
  const settingsSaved = useRef(0)
  const retries = useRef(0)
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const checkSession = useCallback(() => {
    setSession('checking')
    setSessionError(null)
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

  const stopRetry = useCallback(() => {
    if (retryTimer.current) clearTimeout(retryTimer.current)
    retryTimer.current = null
  }, [])

  const setState = useCallback(
    (s: DeskState) => {
      retries.current = 0
      stopRetry()
      setStateRetrying(false)
      setStateRaw(s)
      setStateAt(Date.now())
      setStateError(null)
    },
    [stopRetry],
  )

  // One failed read is usually a server waking up, so it tries again by itself a few times. The last good state stays
  // on screen meanwhile (in memory only).
  const refresh = useCallback(async () => {
    stopRetry()
    const mine = ++reading.current
    const slow = setTimeout(() => mine === reading.current && setStateSlow(true), SLOW_MS)
    try {
      setState(await api<DeskState>('/api/state'))
      setRefreshCount((n) => n + 1)
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return
      setStateError(errText(e))
      const wait = STATE_RETRY_MS[retries.current]
      if (wait == null) return setStateRetrying(false)
      if (retryTimer.current) return
      retries.current++
      setStateRetrying(true)
      retryTimer.current = setTimeout(() => {
        retryTimer.current = null
        void refreshRef.current()
      }, wait)
    } finally {
      clearTimeout(slow)
      if (mine === reading.current) setStateSlow(false)
    }
  }, [setState, stopRetry])
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh

  const readToday = useCallback(() => {
    const saves = settingsSaved.current
    setTodayLoading(true)
    api<TodayFeed>('/api/today')
      .then(
        (t) => {
          scan.done(true)
          // Settings saved while this was on its way are newer than the ones in it.
          setToday((was) => (was && saves !== settingsSaved.current ? { ...t, settings: was.settings } : t))
          setTodayError(null)
        },
        (e: unknown) => {
          scan.done(false)
          setTodayError(errText(e))
        },
      )
      .finally(() => setTodayLoading(false))
  }, [scan])
  const loadToday = useCallback((force = false) => void (scan.ask(Date.now(), force) && readToday()), [scan, readToday])

  // Once a minute while the page is in front; at once when it comes back. The scan with it, once a page has asked for it
  // and what it holds is over its age.
  useEffect(() => {
    if (session !== 'in') return
    void refresh()
    const onVis = () => {
      if (document.visibilityState !== 'visible') return
      void refresh()
      if (scan.again(Date.now())) readToday()
    }
    const timer = setInterval(onVis, STATE_POLL_MS)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      retries.current = 0
      stopRetry()
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [session, refresh, stopRetry, scan, readToday])

  // Plan research: while a plan's research runs (here or in another tab), read the state every 15 s so the result
  // lands, and stop after 25 minutes or when none is running. No polling otherwise.
  const plansRef = useRef(state?.plans)
  plansRef.current = state?.plans
  const pendingN = Object.keys(researchPending).length
  const pendingRef = useRef(pendingN)
  pendingRef.current = pendingN
  const researchActive = session === 'in' && (anyResearchRunning(state?.plans) || pendingN > 0)
  useEffect(() => {
    if (!researchActive) {
      pollSince.current = null
      return
    }
    pollSince.current ??= Date.now()
    const timer = setInterval(() => {
      if (!shouldPollResearch(plansRef.current, pendingRef.current, pollSince.current, Date.now())) return clearInterval(timer)
      if (document.visibilityState === 'visible') void refresh()
    }, RESEARCH_POLL_MS)
    return () => clearInterval(timer)
  }, [researchActive, pollEpoch, refresh])

  const researchPlan = useCallback(
    (planId: string) => {
      const drop = <T,>(rec: Record<string, T>) => {
        const next = { ...rec }
        delete next[planId]
        return next
      }
      setResearchPending((p) => ({ ...p, [planId]: true }))
      setResearchMessage(drop)
      // A new ask starts a fresh window.
      pollSince.current = Date.now()
      setPollEpoch((n) => n + 1)
      plansApi
        .research(planId)
        .then(
          (r) => (r?.state ? setState(r.state) : refresh()),
          (e: unknown) => {
            const text = planResearchError(e instanceof ApiError ? e.status : 0, e instanceof ApiError ? e.message : errText(e))
            if (text) setResearchMessage((m) => ({ ...m, [planId]: text }))
            return refresh()
          },
        )
        .finally(() => setResearchPending(drop))
    },
    [refresh, setState],
  )

  // The one last chosen may have closed since.
  const account = state && !openAccounts(state).includes(picked) ? openAccounts(state)[0]! : picked

  const value = useMemo<Desk>(
    () => ({
      session,
      sessionError,
      passwordRequired,
      state,
      stateError,
      stateAt,
      stateRetrying,
      stateSlow,
      setState,
      refresh,
      refreshCount,
      today,
      todayError,
      todayLoading,
      loadToday,
      setTodaySettings: (settings) => {
        settingsSaved.current++
        setToday((t) => ({ runs: t?.runs ?? [], source: t?.source ?? 'none', settings }))
      },
      account,
      setAccount,
      handoff,
      writePlan: (d) => setHandoff((h) => ({ ...d, n: (h?.n ?? 0) + 1 })),
      signedIn: () => setSession('in'),
      signOut: async () => {
        await api('/api/logout', { method: 'POST' }).catch(() => {})
        setStateRaw(null)
        setToday(null)
        scan.signedOut()
        // With no password set the server lets everyone in, so there is nothing to sign out of.
        checkSession()
      },
      retrySession: checkSession,
      researchPlan,
      researchPending,
      researchMessage,
    }),
    [
      session,
      sessionError,
      passwordRequired,
      state,
      stateError,
      stateAt,
      stateRetrying,
      stateSlow,
      setState,
      refresh,
      refreshCount,
      today,
      todayError,
      todayLoading,
      loadToday,
      account,
      setAccount,
      handoff,
      checkSession,
      researchPlan,
      researchPending,
      researchMessage,
    ],
  )

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}
