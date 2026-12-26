import type { AgentKeyView, AgentScope } from './api'

// Makes an agent key and checks that the server tied it to the account asked for. The page and the server go live
// separately, and a server from before keys had an account ignores the field: the key would reach every account while
// the page says one. Such a key is revoked at once and never shown.

export interface NewKey {
  name: string
  scopes: AgentScope[]
  account?: string
  confirm_execute?: boolean
}
export type Made = { key: string; record: AgentKeyView }

interface Calls {
  create: (b: NewKey) => Promise<Made>
  revoke: (id: string) => Promise<unknown>
}

export async function makeKey(calls: Calls, b: NewKey): Promise<Made> {
  const made = await calls.create(b)
  if ((made.record.account ?? '') === (b.account ?? '')) return made
  try {
    await calls.revoke(made.record.id)
  } catch {
    throw new Error(`The server didn’t limit this key to the account you chose, and revoking it failed. Revoke ${made.record.name} in the list below. The key wasn’t shown to anyone.`)
  }
  throw new Error('No key was made: the server can’t limit a key to one account yet. It needs its latest update first.')
}
