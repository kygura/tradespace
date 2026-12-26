import { KEYS } from '../../lib/keys'
import { Button } from './Button'
import { Dialog } from './Dialog'

/** The list behind "?". */
export function KeysHelp({ onClose }: { onClose: () => void }) {
  return (
    <Dialog onClose={onClose} label="Keyboard" width={420}>
      <div className="p-4 grid gap-4">
        <div className="flex items-center justify-between gap-3">
          <h2 className="m-0 text-lg font-semibold">Keyboard</h2>
          <Button onClick={onClose}>Close</Button>
        </div>
        <dl className="keys">
          {KEYS.map(([key, does]) => (
            <div key={key}>
              <dt>
                <kbd>{key}</kbd>
              </dt>
              <dd>{does}</dd>
            </div>
          ))}
        </dl>
        <p className="m-0 text-text-secondary">Keys only open and move. None of them places, closes or cancels anything.</p>
      </div>
    </Dialog>
  )
}
