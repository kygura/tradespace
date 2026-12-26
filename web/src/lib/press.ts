import { useEffect, useReducer, useRef } from 'react'
import { errText } from './errors'

// What happens between pressing a button and the server's answer. The button locks, so one press is one request. With
// no answer after ten seconds it says so and re-reads what it would have changed; it never sends the request again.

export const LATE_MS = 10_000
export const LATE_TEXT = 'No answer yet, checking'

export interface PressState {
  /** waiting: sent, no answer. checking: still none after ten seconds, so the page is re-reading. */
  phase: 'idle' | 'waiting' | 'checking' | 'failed'
  /** What to say beside the button; null when there is nothing to say. */
  message: string | null
}

/** Does the work of one press. `id` names this press. A returned string is said beside the button (a refusal, say). */
export type PressWork = (id: string) => Promise<string | void>

export class Press {
  state: PressState = { phase: 'idle', message: null }
  private timer: ReturnType<typeof setTimeout> | undefined
  constructor(
    private readonly changed: () => void,
    private readonly lateMs = LATE_MS,
  ) {}

  get locked(): boolean {
    return this.state.phase === 'waiting' || this.state.phase === 'checking'
  }

  /** Runs `work` unless a press is already out; `failed` words what a failure means ("Not placed"). */
  async run(work: PressWork, { recheck, failed }: { recheck?: () => unknown; failed?: string } = {}): Promise<void> {
    if (this.locked) return
    this.set({ phase: 'waiting', message: null })
    this.timer = setTimeout(() => {
      this.set({ phase: 'checking', message: LATE_TEXT })
      void Promise.resolve(recheck?.()).catch(() => {})
    }, this.lateMs)
    try {
      this.set({ phase: 'idle', message: (await work(crypto.randomUUID())) ?? null })
    } catch (e) {
      this.set({ phase: 'failed', message: failed ? `${failed}: ${errText(e)}` : errText(e) })
    } finally {
      this.stop()
    }
  }

  /** Drops what was said, once the form it was about has changed. */
  clear() {
    if (!this.locked && this.state.message) this.set({ phase: 'idle', message: null })
  }

  stop() {
    clearTimeout(this.timer)
  }

  private set(next: PressState) {
    this.state = next
    this.changed()
  }
}

export function usePress(): Press {
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const press = useRef<Press | null>(null)
  press.current ??= new Press(redraw)
  useEffect(() => () => press.current?.stop(), [])
  return press.current
}
