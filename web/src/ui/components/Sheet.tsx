import { useEffect, useLayoutEffect, useRef, type PointerEvent, type ReactNode, type RefObject } from 'react'

const GAP = 8
const EDGE = 12

/** A panel over the page: from the bottom on a phone, under `anchor` on a wider screen. The browser's own dialog keeps
 * focus inside, closes on Escape and gives focus back. */
export function Sheet({ open, onClose, anchor, label, width = 320, children }: { open: boolean; onClose: () => void; anchor: RefObject<HTMLElement | null>; label: string; width?: number; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !open) return
    if (!el.open) el.showModal()
    return () => el.close()
  }, [open])

  // Placed by hand beside its button; index.css overrides all of it on a phone.
  useEffect(() => {
    const el = ref.current
    if (!el || !open) return
    const place = () => {
      const a = anchor.current?.getBoundingClientRect()
      if (!a) return
      const w = Math.min(width, innerWidth - 2 * EDGE)
      const wanted = a.left + a.width / 2 > innerWidth / 2 ? a.right - w : a.left
      const below = innerHeight - a.bottom - GAP - EDGE
      const above = a.top - GAP - EDGE
      const under = below >= Math.min(el.scrollHeight, 280) || below >= above
      el.style.width = `${w}px`
      el.style.left = `${Math.max(EDGE, Math.min(wanted, innerWidth - w - EDGE))}px`
      el.style.top = under ? `${a.bottom + GAP}px` : 'auto'
      el.style.bottom = under ? 'auto' : `${innerHeight - a.top + GAP}px`
      el.style.right = 'auto'
      el.style.maxHeight = `${under ? below : above}px`
    }
    place()
    addEventListener('resize', place)
    return () => removeEventListener('resize', place)
  }, [open, anchor, width])

  // A press on the backdrop lands on the dialog itself, outside its box.
  const outside = (e: PointerEvent) => {
    const r = ref.current!.getBoundingClientRect()
    if (e.target === ref.current && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) onClose()
  }
  if (!open) return null
  return (
    <dialog ref={ref} className="sheet" aria-label={label} onClose={onClose} onPointerDown={outside}>
      {children}
    </dialog>
  )
}
