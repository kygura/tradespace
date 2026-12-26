import { useLayoutEffect, useRef, type PointerEvent, type ReactNode } from 'react'

/** A panel in the middle of the window, for something asked for from the keyboard as much as the mouse. The browser's own
 * dialog keeps focus inside, closes on Escape and gives focus back. `full` fills a phone's screen. */
export function Dialog({ onClose, label, width, full = false, children }: { onClose: () => void; label: string; width: number; full?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const el = ref.current!
    if (!el.open) el.showModal()
    // React's development build runs this twice, and its close is told after the second opening: see onClose below.
    return () => el.close()
  }, [])
  // A press on the backdrop lands on the dialog itself, outside its box.
  const outside = (e: PointerEvent) => {
    const r = ref.current!.getBoundingClientRect()
    if (e.target === ref.current && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) onClose()
  }
  return (
    <dialog ref={ref} className={`dialog ${full ? 'dialog--full' : ''}`} style={{ width }} aria-label={label} onClose={() => !ref.current?.open && onClose()} onPointerDown={outside}>
      {children}
    </dialog>
  )
}
