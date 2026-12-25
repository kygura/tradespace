import { useSaid } from '../../lib/said'

/** Where the one quiet notice shows (lib/said.ts). Mounted once, in the shell. */
export function Said() {
  return (
    <div role="status" className="said">
      {useSaid()}
    </div>
  )
}
