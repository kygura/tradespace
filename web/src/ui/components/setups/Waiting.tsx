import { PressButton } from '..'
import type { WaitingRow } from '../../../lib/board'
import { dayText, spaced } from '../../../lib/num'
import { sayApi } from '../../../lib/say'

/** Something the owner asked to happen later (docs/say.md). Removing it touches nothing else. */
export function Waiting({ w, account = null, onRemoved }: { w: WaitingRow; account?: string | null; onRemoved: () => void }) {
  return (
    <div className="setup-wait">
      <span>
        {spaced(w.words)}, when {spaced(w.when)}.
        <small>
          You wrote “{w.text}”. {account ? `${account}. ` : ''}Ends {dayText(w.expires)}.
        </small>
      </span>
      <PressButton tier="quiet" waiting="Removing…" failed="Not removed" recheck={onRemoved} aria-label={`Remove: ${w.words}`} onPress={async (request) => void (await sayApi.remove(w.id, w.account, request), onRemoved())}>
        Remove
      </PressButton>
    </div>
  )
}
