// Alerts on this phone: the browser's own registration, and the server's record of it (src/push/routes.ts).
import { useCallback, useEffect, useState } from 'react'
import { api, ApiError } from './api'

/** On a phone or a tablet. Only decides what is offered here; the server never goes by it. */
export const isPhone = (nav: Pick<Navigator, 'userAgent'> = navigator) => /Android|iPhone|iPad/.test(nav.userAgent)
const canAlert = () => 'serviceWorker' in navigator && !!navigator.serviceWorker && 'PushManager' in window && 'Notification' in window

const post = <T>(path: string, body: unknown = {}) => api<T>(path, { body })
const registration = async () => {
  const r = await navigator.serviceWorker.getRegistration()
  if (!r) throw new Error('This page isn’t ready for alerts yet. Reload it and try again.')
  return r
}

export const phone = {
  /** null: this server has no alerts yet (the site updates before it does), or this browser can't take them. */
  async on(): Promise<boolean | null> {
    if (!canAlert()) return null
    try {
      const { on } = await api<{ on: boolean }>('/api/phone')
      if (!on || Notification.permission !== 'granted') return false
      return !!(await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription())
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 403)) return null
      throw e
    }
  },
  async turnOn(): Promise<void> {
    // First, while the press still counts as one: Chrome only asks then.
    if ((await Notification.requestPermission()) !== 'granted') throw new Error('Alerts aren’t allowed for Tradespace. Allow notifications in the phone’s settings for this app, then try again.')
    const reg = await registration()
    const { key } = await post<{ key: string }>('/api/phone/key')
    // One made with an older key of the server's can't be used, and Chrome keeps only one.
    await (await reg.pushManager.getSubscription())?.unsubscribe()
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
    await post('/api/phone', { subscription: sub.toJSON() })
  },
  test: () => post<{ sent: true }>('/api/phone/test'),
  async remove(): Promise<void> {
    await post('/api/phone/remove')
    await phone.forget()
  },
  /** Drops the browser's own registration. */
  async forget(): Promise<void> {
    await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription().then((s) => s?.unsubscribe())
  },
}

export function usePhone() {
  const [on, setOn] = useState<boolean | null>(null)
  const load = useCallback(() => phone.on().then(setOn, () => setOn(null)), [])
  useEffect(() => void load(), [load])
  return { on, load }
}
