import { useRef, useState } from 'react'
import { Button } from '../components/Button'
import { usePageTitle } from '../components/PageContainer'
import { ErrorBlock } from '../components/state'
import { api, ApiError, errText } from '../../lib/api'
import { useDesk } from '../../lib/desk'

// Ported from hypertrade (src/ui/pages/Login.tsx).
// Sign-in — docs/design/README.md §10.1. Renders without the shell. Only idle/in-flight/
// error states — no skeletons here. One password, no user name; the hidden
// username field is there so password managers save and fill the entry.

export function Login() {
  usePageTitle('Sign in')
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
      setError(err instanceof ApiError && err.status === 401 ? 'Wrong password. Check it and try again.' : errText(err))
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
          <h1 className="app-wordmark m-0 flex items-center gap-1.5 text-lg uppercase font-semibold tracking-wider font-display">
            Tradespace
            <span className="app-wordmark-dot inline-block w-1.5 h-1.5 bg-accent" />
          </h1>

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
            <span className={submitting ? 'busy-label' : undefined}>{submitting ? 'Signing in…' : 'Sign in'}</span>
          </Button>
        </div>
      </form>
    </div>
  )
}
