import { describe, expect, test } from 'bun:test'
import { makeKey, type NewKey } from './agentKey'

const ask: NewKey = { name: 'bot', scopes: ['trade:read', 'trade:execute'], account: 'propr-paper', confirm_execute: true }

/** A server that ties keys, or an older one that ignores the account. */
function server(ties: boolean, revokeFails = false) {
  const revoked: string[] = []
  return {
    revoked,
    create: async (b: NewKey) => ({ key: 'tsk_secret', record: { id: 'k1', name: b.name, scopes: b.scopes, created_at: '', revoked_at: null, ...(ties && b.account ? { account: b.account } : {}) } }),
    revoke: async (id: string) => {
      if (revokeFails) throw new Error('down')
      revoked.push(id)
    },
  }
}
const message = (p: Promise<unknown>) => p.then(() => '', (e: Error) => e.message)

describe('a new agent key', () => {
  test('comes back when the server tied it to the account asked for', async () => {
    const s = server(true)
    expect((await makeKey(s, ask)).key).toBe('tsk_secret')
    expect(s.revoked).toEqual([])
  })

  test('comes back when no account was asked for', async () => {
    const s = server(false)
    expect((await makeKey(s, { name: 'notes', scopes: ['journal:read'] })).key).toBe('tsk_secret')
    expect(s.revoked).toEqual([])
  })

  test('is revoked and never shown when the server ignored the account', async () => {
    const s = server(false)
    const m = await message(makeKey(s, ask))
    expect(s.revoked).toEqual(['k1'])
    expect(m).toContain('No key was made')
    expect(m).not.toContain('tsk_secret')
  })

  test('names the key to revoke by hand when revoking fails', async () => {
    const m = await message(makeKey(server(false, true), ask))
    expect(m).toContain('Revoke bot')
    expect(m).not.toContain('tsk_secret')
  })
})
