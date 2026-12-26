import { forwardRef, useState, type InputHTMLAttributes } from 'react'
import { grouped } from '../../lib/num'

/** A price he types. It stays as typed while he is in it, and has its thousands apart once he leaves. */
export const PriceInput = forwardRef<HTMLInputElement, Omit<InputHTMLAttributes<HTMLInputElement>, 'value'> & { value: string }>(function PriceInput({ value, onFocus, onBlur, ...props }, ref) {
  const [here, setHere] = useState(false)
  return (
    <input
      ref={ref}
      {...props}
      value={here ? value : grouped(value)}
      onFocus={(e) => {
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
