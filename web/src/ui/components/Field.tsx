import { useId, type ReactElement, cloneElement } from 'react'

/** A form field: its name over the control, then a note, or what is wrong with it. */
export function Field({
  label,
  note,
  error,
  children,
}: {
  label: string
  note?: string
  error?: string | null
  children: ReactElement<{ 'aria-describedby'?: string; 'aria-invalid'?: boolean }>
}) {
  const id = useId()
  const says = error || note
  return (
    <label className="field">
      <span className="label">{label}</span>
      {says ? cloneElement(children, { 'aria-describedby': id, 'aria-invalid': error ? true : undefined }) : children}
      {says && (
        <span id={id} className={`text-xs ${error ? 'text-red-text' : 'text-text-secondary'}`}>
          {says}
        </span>
      )}
    </label>
  )
}
