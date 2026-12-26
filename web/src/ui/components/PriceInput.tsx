import { forwardRef, useLayoutEffect, useRef, useState, type InputHTMLAttributes } from 'react'
import { grouped } from '../../lib/num'

/** A price he types. It stays as typed while he is in it, and has its thousands apart once he leaves. */
export const PriceInput = forwardRef<HTMLInputElement, Omit<InputHTMLAttributes<HTMLInputElement>, 'value'> & { value: string }>(function PriceInput({ value, onFocus, onBlur, ...props }, ref) {
  const [here, setHere] = useState(false)
  // Tab selects the whole number, and taking its commas out would drop that: what he types next has to replace it.
  const all = useRef<HTMLInputElement | null>(null)
  useLayoutEffect(() => {
    if (here) all.current?.select()
    all.current = null
  }, [here])
  return (
    <input
      ref={ref}
      {...props}
      value={here ? value : grouped(value)}
      onFocus={(e) => {
        const x = e.currentTarget
        all.current = x.value && x.selectionStart === 0 && x.selectionEnd === x.value.length ? x : null
        setHere(true)
        onFocus?.(e)
      }}
      onBlur={(e) => {
        setHere(false)
        onBlur?.(e)
      }}
    />
  )
})
