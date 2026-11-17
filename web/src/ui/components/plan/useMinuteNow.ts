import { useEffect, useState } from 'react'

/** The time, updated once a minute: enough for a cooldown's "3 h 20 min", and nothing ticks by the second. */
export function useMinuteNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(id)
  }, [])
  return now
}
