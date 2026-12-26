import { useEffect, useState } from 'react'
import { PageContainer } from '../components'
import { Approvals } from '../components/Approvals'
import { DeskSettingsPanels } from '../components/DeskSettings'
import { Activity } from '../components/agents/Activity'
import { Connect } from '../components/agents/Connect'
import { Connected, type Account } from '../components/agents/Connected'
import { agentKeys, errText, proprApi, type AgentKeysView } from '../../lib/api'
import { useProposals } from '../../lib/proposals'

// Agents: what waits for his answer, who is connected and what each may do, what they did, and how to connect another.
// The keys (tsk_…) open the agent API (/api/v1) and the MCP connector (/api/mcp); `bun run agent key` works on the same.

const PAPER: Account = { id: 'propr-paper', label: 'Paper' }

export function Agents() {
  const proposals = useProposals()
  const [data, setData] = useState<AgentKeysView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = () => {
    setError(null)
    agentKeys.list().then(setData, (e) => setError(errText(e)))
  }
  useEffect(load, [])
  const [accounts, setAccounts] = useState<Account[]>([PAPER])
  const [accountsError, setAccountsError] = useState<string | null>(null)
  useEffect(() => {
    proprApi.accounts().then(
      (r) => setAccounts([...r.accounts, PAPER]),
      () => setAccountsError('Your accounts couldn’t be read, so only Paper is here.'),
    )
  }, [])
  // Read again after a press, so what was done is in the list.
  const [round, setRound] = useState(0)

  // Nobody connected and nothing waiting: only the steps matter, so the empty lists stay away.
  const idle = data?.keys.length === 0 && !data.routine && !proposals.error && !proposals.data?.items.length

  const connect = <Connect accounts={accounts} accountsError={accountsError} onMade={load} none={idle} />

  return (
    <PageContainer title="Agents" quiet>
      <div className="agents">
        <div>
          {!idle && <Approvals data={proposals.data} error={proposals.error} onChange={proposals.refetch} />}
          {!idle && <Connected
            data={data}
            error={error}
            onRetry={load}
            accounts={accounts}
            onChange={(v) => {
              setData((d) => d && { ...d, ...v })
              setRound((n) => n + 1)
            }}
          />}
          {idle && connect}
        </div>
        <div>
          {!idle && connect}
          <DeskSettingsPanels open={!idle} />
        </div>
        {!idle && (
          <div>
            <Activity round={round} keys={data?.keys ?? []} />
          </div>
        )}
      </div>
    </PageContainer>
  )
}
