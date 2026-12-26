// The orders waiting for his answer and each account's mode, read once a minute by the shell for every page.
import { createContext, useContext } from 'react'
import type { AccountMode, ProprProposal } from './api'
import type { Loaded } from './hooks'

export type Proposals = Loaded<{ modes: Record<string, AccountMode>; items: ProprProposal[] }>

export const ProposalsCtx = createContext<Proposals | null>(null)

export function useProposals(): Proposals {
  const p = useContext(ProposalsCtx)
  if (!p) throw new Error('useProposals outside AppShell')
  return p
}
