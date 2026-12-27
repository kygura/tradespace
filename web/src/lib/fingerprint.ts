// The fingerprint a phone gives before an order goes out (src/devices/fingerprint.ts). The server says when one is needed,
// and for what: the press is sent, answered 428 with a challenge, and sent once more with what the phone signed.
import { api, ApiError } from './api'
import { holdFor } from './build'

const NO_SUPPORT = 'This browser can’t ask for a fingerprint. Open Tradespace in Chrome.'
const plain = (e: unknown, stopped: string) => (e instanceof DOMException ? new Error(e.name === 'NotAllowedError' || e.name === 'AbortError' ? stopped : 'The phone couldn’t read the fingerprint. Try again.') : e)

/** api(), asking for the fingerprint when the server wants one. The body has to be the same both times. */
export const withFingerprint = <T>(path: string, opts: { method?: string; body: object }): Promise<T> => holdFor(() => signedApi<T>(path, opts))

async function signedApi<T>(path: string, opts: { method?: string; body: object }): Promise<T> {
  try {
    return await api<T>(path, opts)
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== 'fingerprint') throw e
    if (typeof PublicKeyCredential === 'undefined' || !PublicKeyCredential.parseRequestOptionsFromJSON) throw new Error(NO_SUPPORT)
    const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(e.options as PublicKeyCredentialRequestOptionsJSON)
    const signed = (await navigator.credentials.get({ publicKey }).catch((x) => {
      throw plain(x, 'No fingerprint was given, so nothing was done.')
    })) as PublicKeyCredential
    return api<T>(path, { ...opts, body: { ...opts.body, fingerprint: signed.toJSON() } })
  }
}

export interface DeviceRow {
  id: string
  name: string
  phone: boolean
  /** When it signed in. */
  since: string
  here: boolean
  fingerprint: boolean
  allowed: boolean
}
export interface DeviceList {
  /** Approving takes a fingerprint, or a computer a phone has allowed. */
  strict: boolean
  items: DeviceRow[]
}

export const devices = {
  /** null: this server doesn't know devices yet (the site updates before it does). */
  list: () =>
    api<DeviceList>('/api/devices').catch((e) => {
      if (e instanceof ApiError && (e.status === 404 || e.status === 403)) return null
      throw e
    }),
  setUp: () => holdFor(setUpFingerprint),
  allow: (id: string) => withFingerprint<DeviceList>(`/api/devices/${encodeURIComponent(id)}/allow`, { body: {} }),
  remove: (id: string) => api<DeviceList>(`/api/devices/${encodeURIComponent(id)}/remove`, { body: {} }),
}

async function setUpFingerprint(): Promise<DeviceList> {
  if (typeof PublicKeyCredential === 'undefined' || !PublicKeyCredential.parseCreationOptionsFromJSON) throw new Error(NO_SUPPORT)
  const { options } = await api<{ options: PublicKeyCredentialCreationOptionsJSON }>('/api/devices/fingerprint/options', { body: {} })
  const made = (await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) }).catch((x) => {
    throw plain(x, 'No fingerprint was given, so it isn’t set up.')
  })) as PublicKeyCredential
  return api<DeviceList>('/api/devices/fingerprint', { body: { response: made.toJSON() } })
}
