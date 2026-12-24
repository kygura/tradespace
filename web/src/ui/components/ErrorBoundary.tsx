import { Component, type ReactNode } from 'react'
import { ErrorBlock } from './state'

// A screen that throws while rendering shows this instead of blanking the whole page. `resetKey` (the path) clears it, so
// another screen opens normally. The retry reloads: the usual cause is a page left open across a deploy, whose chunks are gone.
export class ErrorBoundary extends Component<{ children: ReactNode; resetKey?: string }, { message: string | null }> {
  state = { message: null as string | null }

  static getDerivedStateFromError(e: unknown) {
    return { message: (e instanceof Error ? e.message : String(e)) || 'unknown error' }
  }

  componentDidUpdate(prev: { resetKey?: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.message != null) this.setState({ message: null })
  }

  render() {
    if (this.state.message == null) return this.props.children
    return (
      <div className="p-3">
        <ErrorBlock message={`This screen failed: ${this.state.message}`} onRetry={() => location.reload()} />
      </div>
    )
  }
}
