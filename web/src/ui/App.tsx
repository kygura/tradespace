import { lazy, Suspense, type ReactNode } from 'react'
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router'
import { AppShell, ErrorBlock, ErrorBoundary, OfflineBlock, PageContainer, SkeletonRows } from './components'
import { DeskProvider, useDesk } from '../lib/desk'
import type { DeskState } from '../lib/types'
import { Login } from './pages/Login'
import { Today } from './pages/Today'
import { Journal } from './pages/Journal'
import { Accounts } from './pages/Accounts'
import { Theses } from './pages/Theses'
import { Regime } from './pages/Regime'
import { AgentKeys } from './pages/AgentKeys'

// Performance pulls in Recharts: its own chunk, fetched when the screen first opens.
const Performance = lazy(() => import('./pages/Performance').then((m) => ({ default: m.Performance })))
// Simulate also draws with Recharts.
const Goals = lazy(() => import('./pages/Goals').then((m) => ({ default: m.Goals })))
const Simulate = lazy(() => import('./pages/Simulate').then((m) => ({ default: m.Simulate })))

// The desk: sign-in, then seven screens under hypertrade's app shell. The session is a cookie the API sets; any 401
// drops back to the sign-in screen (lib/api.ts).

/** A screen that needs the journal's state: skeleton while it loads, the server's error if it can't. */
function WithState({ children }: { children: (state: DeskState) => ReactNode }) {
  const { state, stateError, refresh } = useDesk()
  if (state) {
    return (
      <>
        {stateError && <ErrorBlock message={`Showing the last read. ${stateError}`} onRetry={() => void refresh()} />}
        {children(state)}
      </>
    )
  }
  return <PageContainer className="py-3">{stateError ? <ErrorBlock message={stateError} onRetry={() => void refresh()} /> : <SkeletonRows rows={4} />}</PageContainer>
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
          title={sessionError ? 'The desk’s API can’t start' : 'The desk’s API isn’t answering'}
          message={sessionError ?? 'Locally, start it with: bun run journal. Then retry.'}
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
          <Route path="/today" element={<Today />} />
          <Route path="/regime" element={<Regime />} />
          <Route
            path="/goals/:id?"
            element={
              <Suspense fallback={<PageContainer className="py-3"><SkeletonRows rows={4} /></PageContainer>}>
                <Goals />
              </Suspense>
            }
          />
          <Route path="/theses/:kind?/:key?" element={<Theses />} />
          <Route path="/journal" element={<WithState>{(s) => <Journal state={s} />}</WithState>} />
          <Route
            path="/performance/:scope?"
            element={
              <WithState>
                {(s) => (
                  <Suspense fallback={<PageContainer className="py-3"><SkeletonRows rows={4} /></PageContainer>}>
                    <Performance state={s} />
                  </Suspense>
                )}
              </WithState>
            }
          />
          <Route
            path="/simulate/:tab?"
            element={
              <Suspense fallback={<PageContainer className="py-3"><SkeletonRows rows={4} /></PageContainer>}>
                <Simulate />
              </Suspense>
            }
          />
          <Route path="/accounts" element={<WithState>{(s) => <Accounts state={s} />}</WithState>} />
          <Route path="/keys" element={<AgentKeys />} />
          <Route path="*" element={<Navigate to="/today" replace />} />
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
