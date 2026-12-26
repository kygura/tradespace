import type { ReactNode } from 'react'
import { useDesk } from '../../lib/desk'
import { readAgain } from '../../lib/hooks'
import { useMarkets } from '../../lib/live'
import { ErrorBlock, Quiet } from './state'

/** Nothing has answered since the page opened. */
export const useDown = () => {
  const { state, stateError } = useDesk()
  return !state && !!stateError
}

/** Around a page's panels: while nothing answers, one line at the top with one button, and the panels stay quiet. */
export function WhileDown({ children }: { children: ReactNode }) {
  const { refresh } = useDesk()
  const { refetch } = useMarkets()
  const down = useDown()
  const again = () => {
    void refresh()
    refetch()
    readAgain()
  }
  return (
    <Quiet.Provider value={down}>
      {down && (
        <Quiet.Provider value={false}>
          <ErrorBlock message="The desk isn’t answering. It is asked again by itself every few seconds." onRetry={again} />
        </Quiet.Provider>
      )}
      {children}
    </Quiet.Provider>
  )
}
