import { useState } from 'react'
import { Button } from '../components'
import { errText } from '../../lib/api'
import { saveBranch, type SimBranch } from '../../lib/sim'

/** SAVE AS BRANCH: keeps a path in the desk's saved branches. */
export function SaveButton({ branch }: { branch: Pick<SimBranch, 'name' | 'config'> }) {
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | string>('idle')
  if (state === 'saved') return <span className="text-xs text-text-secondary">Saved to branches</span>
  return (
    <span className="flex items-center gap-2">
      <Button
        className="whitespace-nowrap flex-shrink-0"
        tier="plain"
        disabled={state === 'saving'}
        onClick={async () => {
          setState('saving')
          try {
            await saveBranch(branch.name, branch.config)
            setState('saved')
          } catch (e) {
            setState(errText(e))
          }
        }}
      >
        {state === 'saving' ? 'Saving…' : 'Save as branch'}
      </Button>
      {state !== 'idle' && state !== 'saving' && <span className="text-xs text-red-text">{state}</span>}
    </span>
  )
}
