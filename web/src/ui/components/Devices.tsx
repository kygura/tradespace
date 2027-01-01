// On Accounts: this phone (its alerts, its fingerprint) and every other device that is signed in. Each part shows once the
// server knows it (lib/phone.ts, lib/fingerprint.ts).
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { devices, type DeviceList, type DeviceRow } from '../../lib/fingerprint'
import { ago } from '../../lib/num'
import { isPhone, phone, usePhone } from '../../lib/phone'
import { PressButton } from './Button'
import { Panel, PanelBody, PanelHeader } from './Panel'

export function Devices() {
  const alerts = usePhone()
  const [list, setList] = useState<DeviceList | null>(null)
  const load = useCallback(() => devices.list().then(setList, () => setList(null)), [])
  useEffect(() => void load(), [load])
  const here = list?.items.find((d) => d.here)
  const others = list?.items.filter((d) => !d.here) ?? []
  const mayAllow = !!here?.fingerprint
  return (
    <>
      {isPhone() && (alerts.on != null || here) && <ThisPhone on={alerts.on} loadAlerts={alerts.load} here={here} onList={setList} />}
      {others.length > 0 && (
        <Panel>
          <PanelHeader title="Signed in" />
          <PanelBody className="p-[var(--panel-pad)] flex flex-col">
            {others.map((d) => (
              <Other key={d.id} d={d} strict={list!.strict} mayAllow={mayAllow} onList={setList} />
            ))}
          </PanelBody>
        </Panel>
      )}
    </>
  )
}

const Row = ({ children }: { children: ReactNode }) => <div className="flex flex-col gap-2 py-3 border-b border-border-subtle first:pt-0 last:border-b-0 last:pb-0">{children}</div>

function ThisPhone({ on, loadAlerts, here, onList }: { on: boolean | null; loadAlerts: () => Promise<unknown>; here: DeviceRow | undefined; onList: (l: DeviceList) => void }) {
  const removeAll = async () => {
    await devices.remove(here!.id)
    // The server has forgotten this phone; the browser's own registration goes too.
    await phone.forget().catch(() => {})
    location.reload()
  }
  return (
    <Panel>
      <PanelHeader title="This phone" />
      <PanelBody className="p-[var(--panel-pad)] flex flex-col">
        {on != null && (
          <Row>
            <p className="m-0 text-text-secondary">
              {on ? 'Alerts are on. It rings when an order needs your OK, a position or a limit needs you, an order fails or the server stops.' : 'Get an alert when an order needs your OK, a position or a limit needs you, an order fails or the server stops. It never shows a size, a price or a balance.'}
            </p>
            {on ? (
              <PressButton waiting="Sending…" failed="Not sent" onPress={() => phone.test().then(() => 'Sent.')}>
                Send a test
              </PressButton>
            ) : (
              <PressButton tier="primary" waiting="Turning on…" failed="Not turned on" onPress={() => phone.turnOn().then(loadAlerts).then(() => {})}>
                Turn on alerts
              </PressButton>
            )}
          </Row>
        )}
        {here && (
          <Row>
            <p className="m-0 text-text-secondary">
              {here.fingerprint
                ? 'Your fingerprint is asked for each order you approve here, and before an account goes to Automatic, a plan is armed on one that is, an agent may trade or exchange keys change.'
                : 'Set up your fingerprint to approve orders here. The phone’s PIN works too. After that, a computer can approve only once you allow it from a phone.'}
            </p>
            {!here.fingerprint && (
              <PressButton tier={on === false ? 'plain' : 'primary'} waiting="Setting up…" failed="Not set up" onPress={() => devices.setUp().then(onList)}>
                Set up fingerprint
              </PressButton>
            )}
          </Row>
        )}
        {(here || on) && (
          <Row>
            {here ? (
              <PressButton tier="danger" waiting="Removing…" failed="Not removed" confirm={{ ask: 'This signs the phone out and ends its alerts and fingerprint.', go: 'Remove phone' }} onPress={removeAll}>
                Remove
              </PressButton>
            ) : (
              <PressButton tier="danger" waiting="Removing…" failed="Not removed" onPress={() => phone.remove().then(loadAlerts).then(() => {})}>
                Remove
              </PressButton>
            )}
          </Row>
        )}
      </PanelBody>
    </Panel>
  )
}

/** What this device may do about an order. */
const says = (d: DeviceRow, strict: boolean) => (d.fingerprint ? 'Approves with a fingerprint' : !strict ? null : d.phone ? 'Can’t approve until its fingerprint is set up' : d.allowed ? 'Can approve orders' : 'Can’t approve orders')

function Other({ d, strict, mayAllow, onList }: { d: DeviceRow; strict: boolean; mayAllow: boolean; onList: (l: DeviceList) => void }) {
  const can = says(d, strict)
  return (
    <Row>
      <div>
        <div className="font-medium">{d.name}</div>
        <div className="text-text-secondary">
          Signed in {ago(d.since)}
          {can && `. ${can}.`}
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        {strict && mayAllow && !d.phone && !d.fingerprint && !d.allowed && (
          <PressButton waiting="Allowing…" failed="Not allowed" confirm={{ ask: `Let ${d.name} approve orders with two presses?`, go: 'Allow it', keep: 'Not now' }} aria-label={`Allow ${d.name}`} onPress={() => devices.allow(d.id).then(onList)}>
            Allow
          </PressButton>
        )}
        <PressButton tier="danger" waiting="Removing…" failed="Not removed" confirm={{ ask: `This signs ${d.name} out and ends its alerts and fingerprint.`, go: 'Remove it' }} aria-label={`Remove ${d.name}`} onPress={() => devices.remove(d.id).then(onList)}>
          Remove
        </PressButton>
      </div>
    </Row>
  )
}
