// This phone, on Accounts: alerts on the lock screen. Shown on a phone, once the server knows how to ring one.
import { isPhone, phone, usePhone } from '../../lib/phone'
import { PressButton } from './Button'
import { Panel, PanelBody, PanelHeader } from './Panel'

export function ThisPhone() {
  const { on, load } = usePhone()
  if (on == null || !isPhone()) return null
  const then = (f: () => Promise<unknown>) => async () => {
    await f()
    await load()
  }
  return (
    <Panel>
      <PanelHeader title="This phone" />
      <PanelBody className="p-[var(--panel-pad)] flex flex-col gap-3">
        <p className="m-0 text-text-secondary">
          {on ? 'Alerts are on. It rings when an order needs your OK, a position or a limit needs you, an order fails or the server stops.' : 'Get an alert when an order needs your OK, a position or a limit needs you, an order fails or the server stops. It never shows a size, a price or a balance.'}
        </p>
        <div className="flex flex-wrap gap-2">
          {on ? (
            <>
              <PressButton waiting="Sending…" failed="Not sent" onPress={() => phone.test().then(() => 'Sent.')}>
                Send a test
              </PressButton>
              <PressButton tier="danger" waiting="Removing…" failed="Not removed" onPress={then(phone.remove)}>
                Remove
              </PressButton>
            </>
          ) : (
            <PressButton tier="primary" waiting="Turning on…" failed="Not turned on" onPress={then(phone.turnOn)}>
              Turn on alerts
            </PressButton>
          )}
        </div>
      </PanelBody>
    </Panel>
  )
}
