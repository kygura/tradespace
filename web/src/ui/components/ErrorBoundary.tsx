import { Component, type ReactNode } from 'react'
import { ErrorBlock } from './state'

// A screen that throws while rendering shows this instead of blanking the whole page. `resetKey` (the path) clears it, so
// another screen opens normally. The retry reloads: the usual cause is a page left open across a deploy, whose chunks are gone.
export class ErrorBoundary extends Component<{ children: ReactNode; resetKey?: string }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(e: unknown) {
    console.error('This screen failed:', e)
  }

  componentDidUpdate(prev: { resetKey?: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.failed) this.setState({ failed: false })
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <div className="p-3">
        <ErrorBlock message="This screen couldn’t open. Try again to reload it." onRetry={() => location.reload()} />
      </div>
    )
  }
}
