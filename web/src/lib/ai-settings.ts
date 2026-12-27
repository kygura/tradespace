import type { AiChoice, AiSettings } from './api'

export const AI_LABEL: Record<AiChoice, string> = { auto: 'API first, routine as fallback', routine: 'Routine only', api: 'API only' }

/** What the setting means with what the server has now. */
export function aiNow({ choice, api, routine }: AiSettings): string {
  const noKey = 'The server has no API key'
  const noRoutine = 'The server can’t start the routine'
  if (choice === 'api') return api ? 'The API answers. Without credits, Claude’s features fail and say so.' : `${noKey}, so Claude’s features are off.`
  if (choice === 'routine') return routine ? 'The routine answers, in a few minutes each time.' : `${noRoutine}, so Claude’s features are off.`
  if (api) return routine ? 'The API answers, and the routine when its credits run out.' : `The API answers. ${noRoutine}, so there is no fallback.`
  return routine ? `${noKey}, so the routine answers, in a few minutes each time.` : `${noKey} and can’t start the routine, so Claude’s features are off.`
}
