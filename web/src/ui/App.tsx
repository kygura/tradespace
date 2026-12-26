import { lazy, Suspense, type ReactNode } from 'react'
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router'
import { AppShell, ErrorBlock, ErrorBoundary, OfflineBlock, PageContainer, SkeletonRows } from './components'
import { ACCOUNTS, AGENTS, GOALS, PERFORMANCE, RESEARCH, SIMULATE, THESES, movedTo } from '../lib/places'
import { DeskProvider, useDesk } from '../lib/desk'
import type { DeskState } from '../lib/types'
import { Login } from './pages/Login'
import { Trade } from './pages/Trade'
import { Today } from './pages/Today'
import { Journal } from './pages/Journal'
import { Accounts } from './pages/Accounts'
import { Ideas } from './pages/Ideas'
import { Theses } from './pages/Theses'
import { Regime } from './pages/Regime'
import { AgentKeys } from './pages/AgentKeys'
import { ExchangeKeys } from './pages/ExchangeKeys'

// Performance pulls in Recharts: its own chunk, fetched when the screen first opens.
const Performance = lazy(() => import('./pages/Performance').then((m) => ({ default: m.Performance })))
// Simulate also draws with Recharts.
const Goals = lazy(() => import('./pages/Goals').then((m) => ({ default: m.Goals })))
const Simulate = lazy(() => import('./pages/Simulate').then((m) => ({ default: m.Simulate })))

// The desk: sign-in, then its pages under the app shell, Trade first. The session is a cookie the API sets; any 401
// drops back to the sign-in screen (lib/api.ts).

/** A screen that needs the journal's state: a skeleton until the first good read, with a line saying so when one fails.
 * After that the last good read stays, whatever later ones do. */
function WithState({ title, children }: { title: string; children: (state: DeskState) => ReactNode }) {
  const { state, stateAt, stateError, stateRetrying, refresh } = useDesk()
  const problem = stateError && stateRetrying ? 'The desk didn’t answer. Trying again in a few seconds.' : stateError
  if (state) {
    return (
      <>
        {stateError && <ErrorBlock since={stateAt} message={problem!} onRetry={() => void refresh()} />}
        {children(state)}
      </>
    )
  }
  return (
    <PageContainer title={title} className="py-3">
      {stateError && <ErrorBlock message={problem ?? stateError} onRetry={() => void refresh()} />}
      {(!stateError || stateRetrying) && <SkeletonRows rows={4} />}
    </PageContainer>
  )
}

/** An old address opens the page that took its place, with whatever came after it. Anything else opens Trade. */
function Moved() {
  const { pathname, search, hash, state } = useLocation()
  const to = movedTo(pathname)
  return to ? <Navigate to={{ pathname: to, search, hash }} state={state} replace /> : <Navigate to="/trade" replace />
}

function Root() {
  const { pathname } = useLocation()
  const { session, sessionError, retrySession } = useDesk()
  if (session === 'checking') {
    return (
      <div className="flex items-center justify-center px-4" style={{ minHeight: '100dvh' }}>
        <div className="w-full max-w-[320px]">
          <SkeletonRows />
        </div>
      </div>
    )
  }
  if (session === 'unreachable') {
    return (
      <div className="flex items-center justify-center px-4" style={{ minHeight: '100dvh' }}>
        <OfflineBlock
          title={sessionError ? 'The desk can’t open right now' : 'Can’t reach the desk'}
          message={sessionError ?? 'Check your connection, then try again. Nothing is lost.'}
          onRetry={retrySession}
        />
      </div>
    )
  }
  if (session === 'out') return <Login />
  return (
    <AppShell>
      <ErrorBoundary resetKey={pathname}>
        <Routes>
          <Route path="/trade/:coin?" element={<Trade />} />
          <Route path="/today" element={<Today />} />
          <Route path="/research/ideas" element={<Ideas />} />
          <Route path="/research/regime" element={<Regime />} />
          <Route
            path={`${GOALS}/:id?`}
            element={
              <Suspense fallback={<PageContainer title="Goals" className="py-3"><SkeletonRows rows={4} /></PageContainer>}>
                <Goals />
              </Suspense>
            }
          />
          <Route path={`${THESES}/:kind?/:key?`} element={<Theses />} />
          <Route path="/journal" element={<WithState title="Journal">{(s) => <Journal state={s} />}</WithState>} />
          <Route
            path={`${PERFORMANCE}/:scope?`}
            element={
              <WithState title="Performance">
                {(s) => (
                  <Suspense fallback={<PageContainer title="Performance" className="py-3"><SkeletonRows rows={4} /></PageContainer>}>
                    <Performance state={s} />
                  </Suspense>
                )}
              </WithState>
            }
          />
          <Route
            path={`${SIMULATE}/:tab?`}
            element={
              <Suspense fallback={<PageContainer title="Simulate" className="py-3"><SkeletonRows rows={4} /></PageContainer>}>
                <Simulate />
              </Suspense>
            }
          />
          <Route path={ACCOUNTS} element={<WithState title="Accounts">{(s) => <Accounts state={s} />}</WithState>} />
          <Route path={AGENTS} element={<AgentKeys />} />
          <Route path="/accounts/keys" element={<ExchangeKeys />} />
          <Route path={RESEARCH} element={<Navigate to="/research/regime" replace />} />
          <Route path="*" element={<Moved />} />
        </Routes>
      </ErrorBoundary>
    </AppShell>
  )
}

export default function App() {
  return (
    <ErrorBoundary>
      <BrowserRouter>
        <DeskProvider>
          <Root />
        </DeskProvider>
      </BrowserRouter>
    </ErrorBoundary>
  )
}
