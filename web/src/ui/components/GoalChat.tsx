import { useEffect, useRef, useState } from 'react'
import { Button, ErrorBlock, Panel, PanelBody, PanelHeader, SkeletonRows } from '.'
import { ApiError, errText, goalsApi, type GoalChatTurn } from '../../lib/api'
import { useAskDone, type AskView } from '../../lib/asks'
import { prefersReducedMotion } from '../../lib/ease'
import { AskPr, AskWait } from './AskWait'

/** The talk with a goal, or with a plan: Claude answers and makes the change itself, at once or a few minutes later (lib/asks.ts). */
export function GoalChat({ id, plan, over = false, asked: first, turns, ask, enabled, onChanged }: { id: string; plan: boolean; /** A plan that has ended can't be changed. */ over?: boolean; /** What he asked for when the plan was written. */ asked?: string; turns: GoalChatTurn[]; ask: AskView | null; enabled: boolean; onChanged: () => void }) {
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [local, setLocal] = useState<GoalChatTurn[]>([])
  const [error, setError] = useState<string | null>(null)
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => setLocal([]), [turns])
  const running = ask?.state === 'running'
  const busy = sending || running
  useAskDone(ask, onChanged)
  // Asked and not in the talk yet: the server adds both turns with the answer.
  const open: GoalChatTurn[] = ask && ask.state !== 'done' && ask.question ? [{ role: 'user', text: ask.question, at: ask.createdAt }] : []
  // In braces: newer Chrome returns a promise from scrollIntoView, and React would call it as the effect's cleanup.
  // Only once something was asked: the page opens at its top, not at the chat.
  const asked = useRef(false)
  if (busy) asked.current = true
  useEffect(() => {
    if (asked.current) void end.current?.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
  }, [turns.length, local.length, busy])
  const all = [...turns, ...(local.length ? local : open)]

  async function send(what = draft) {
    const text = what.trim()
    if (!text || busy) return
    setSending(true)
    setError(null)
    setLocal([{ role: 'user', text, at: new Date().toISOString() }])
    setDraft('')
    try {
      await goalsApi.chat(id, text)
      onChanged()
    } catch (e) {
      setError(e instanceof ApiError && e.status === 503 ? 'Chat is switched off on the desk.' : errText(e))
      setDraft(text)
      setLocal([])
      onChanged()
    } finally {
      setSending(false)
    }
  }

  return (
    <Panel>
      <PanelHeader title={over ? 'Ask about it' : plan ? 'Change the plan' : 'Talk to this goal'} />
      <PanelBody className="p-[var(--panel-pad)] flex flex-col gap-2">
        {all.length === 0 && !plan && <p className="m-0 text-xs text-text-secondary">Tell it what changed: a level you moved, a thesis, a decision, a step done. Claude answers and changes the steps itself.</p>}
        <div className="flex flex-col gap-2 max-h-[28rem] overflow-y-auto">
          {first && (
            <div className="grid gap-1">
              <small className="text-xs text-text-secondary">You asked</small>
              <p className="m-0 whitespace-pre-wrap">{first}</p>
            </div>
          )}
          {all.slice(-30).map((t, i) =>
            t.role === 'user' ? (
              <div key={i} className="self-end max-w-[85%] rounded-control border border-border px-3 py-2 text-sm text-text-primary whitespace-pre-wrap">
                {t.text}
              </div>
            ) : (
              <div key={i} className="flex flex-col gap-1">
                <div className="text-sm text-text-primary whitespace-pre-wrap leading-relaxed">{t.text}</div>
                {t.changes?.length ? (
                  <ul className="m-0 pl-4 text-xs text-text-secondary">
                    {t.changes.map((c, j) => (
                      <li key={j}>{c}</li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ),
          )}
          {running ? <AskWait doing="Claude is working on it." /> : sending && <SkeletonRows rows={2} />}
          {ask?.state === 'done' && <AskPr ask={ask} />}
          <div ref={end} />
        </div>
        {!busy && (error ?? (ask?.state === 'failed' ? ask.error : null)) && <ErrorBlock message={error ?? ask!.error!} onRetry={!error && ask?.question ? () => void send(ask.question!) : undefined} />}
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            void send()
          }}
        >
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault()
                void send()
              }
            }}
            rows={3}
            maxLength={4000}
            className="w-full"
            placeholder={over ? 'Why did it end?' : plan ? 'Take half off at 8% up instead; run it a month longer…' : 'Move the short zone up; add a SOL short on the 4h if it loses last week’s low…'}
            disabled={busy || !enabled}
          />
          <div className="flex justify-end">
            <Button tier={plan ? 'plain' : 'primary'} type="submit" disabled={busy || !enabled || !draft.trim()}>
              {busy ? 'Working…' : 'Send'}
            </Button>
          </div>
        </form>
      </PanelBody>
    </Panel>
  )
}
