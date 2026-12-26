import { afterEach, describe, expect, test } from 'bun:test'
import { withFingerprint } from './fingerprint'

const g = globalThis as Record<string, unknown>
const real = { fetch: globalThis.fetch, nav: Object.getOwnPropertyDescriptor(globalThis, 'navigator'), cred: g.PublicKeyCredential }
afterEach(() => {
  globalThis.fetch = real.fetch
  if (real.nav) Object.defineProperty(globalThis, 'navigator', real.nav)
  g.PublicKeyCredential = real.cred
})

function world(get: () => Promise<unknown>, answers: Response[]) {
  const sent: unknown[] = []
  globalThis.fetch = (async (_p: string, o: RequestInit) => (sent.push(JSON.parse(String(o.body))), answers.shift()!)) as unknown as typeof fetch
  g.PublicKeyCredential = { parseRequestOptionsFromJSON: (o: unknown) => o }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { credentials: { get } } })
  return sent
}
const asks = () => Response.json({ error: 'x', code: 'fingerprint', options: { challenge: 'c' } }, { status: 428 })

describe('withFingerprint', () => {
  test('the press goes once more with what the phone signed, and only when asked', async () => {
    const sent = world(async () => ({ toJSON: () => ({ id: 'signed' }) }), [asks(), Response.json({ ok: 1 }), Response.json({ ok: 2 })])
    expect(await withFingerprint<{ ok: number }>('/api/x', { body: { a: 1 } })).toEqual({ ok: 1 })
    expect(sent).toEqual([{ a: 1 }, { a: 1, fingerprint: { id: 'signed' } }])
    expect(await withFingerprint<{ ok: number }>('/api/x', { body: {} })).toEqual({ ok: 2 })
  })
  test('no fingerprint given, or a wrong one: nothing more is sent', async () => {
    const no = world(async () => Promise.reject(new DOMException('', 'NotAllowedError')), [asks()])
    await expect(withFingerprint('/api/x', { body: {} })).rejects.toThrow('No fingerprint was given, so nothing was done.')
    expect(no.length).toBe(1)
    const wrong = world(async () => ({ toJSON: () => ({}) }), [asks(), Response.json({ error: 'It didn’t match.', code: 'fingerprint_wrong' }, { status: 403 })])
    await expect(withFingerprint('/api/x', { body: {} })).rejects.toThrow('It didn’t match.')
    expect(wrong.length).toBe(2)
  })
})
