import { useRef, useState } from 'react'
import { Button } from '../components/Button'
import { ErrorBlock } from '../components/state'
import { api, ApiError } from '../../lib/api'
import { useDesk } from '../../lib/desk'

// Ported from hypertrade (src/ui/pages/Login.tsx).
// Sign-in — docs/design/README.md §10.1. Renders without the shell. Only idle/in-flight/
// error states — no skeletons here. One password, no user name; the hidden
// username field is there so password managers save and fill the entry.

export function Login() {
  const { signedIn } = useDesk()
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setSubmitting(true)
    setError(null)
    try {
      await api('/api/login', { body: { password } })
      signedIn()
    } catch (err) {
      setError(err instanceof ApiError && err.status === 401 ? 'Wrong password. Check it and try again.' : err instanceof Error ? err.message : 'Request failed')
      inputRef.current?.focus()
      inputRef.current?.select()
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="flex items-center justify-center px-4" style={{ minHeight: '100dvh' }}>
      <form onSubmit={submit} className="panel w-full max-w-[320px]">
        <div className="p-4 flex flex-col gap-3">
          <div className="app-wordmark flex items-center gap-1.5 text-lg uppercase font-semibold tracking-wider font-display">
            Tradespace
            <span className="app-wordmark-dot inline-block w-1.5 h-1.5 bg-accent" />
          </div>

          <input type="text" name="username" autoComplete="username" value="desk" readOnly hidden />
          <label className="flex flex-col gap-1">
            <span className="label">Password</span>
            <input
              ref={inputRef}
              type="password"
              name="password"
              autoFocus
              required
              autoComplete="current-password"
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'login-error' : undefined}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full"
            />
          </label>

          {error && (
            <div id="login-error">
              <ErrorBlock message={error} />
            </div>
          )}

          <Button tier="neutral" type="submit" disabled={submitting} className="w-full" style={{ height: 'var(--control-lg)' }}>
            <span className={submitting ? 'pulse-label' : undefined}>{submitting ? 'Signing in…' : 'Sign in'}</span>
          </Button>
        </div>
      </form>
    </div>
  )
}
