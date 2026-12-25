import { useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { LOOKS, useLook } from '../../lib/look'
import { Button } from './Button'
import { Segmented } from './Segmented'
import { Sheet } from './Sheet'

// AppMenu: how the desk looks, the agent keys and signing out.

export function AppMenu({ passwordRequired, onSignOut }: { passwordRequired: boolean; onSignOut: () => void }) {
  const [open, setOpen] = useState(false)
  const [look, setLook] = useLook()
  const button = useRef<HTMLButtonElement>(null)
  const navigate = useNavigate()
  const close = () => setOpen(false)
  return (
    <>
      <Button ref={button} aria-label="Menu" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)} className="!px-0 w-[var(--control)] flex-shrink-0">
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
          <path d="M2 4h12M2 8h12M2 12h12" />
        </svg>
      </Button>
      <Sheet open={open} onClose={close} anchor={button} label="Menu" width={280}>
        <div className="p-4 flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <span className="label">Look</span>
            <Segmented className="seg--wrap" label="Look" options={LOOKS} value={look} onChange={setLook} />
          </div>
          {passwordRequired && (
            <div className="flex flex-col gap-2 border-t border-border pt-4">
              <Button
                onClick={() => {
                  close()
                  navigate('/keys')
                }}
              >
                Agent keys
              </Button>
              <Button
                onClick={() => {
                  close()
                  onSignOut()
                }}
              >
                Sign out
              </Button>
            </div>
          )}
        </div>
      </Sheet>
    </>
  )
}
