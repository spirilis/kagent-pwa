// One agent's chats: "New chat" is the first row, then the chats (swipe one left to delete it). Swipe the page
// itself (anywhere but a chat row) left/right for the next/previous agent, in the order Chats lists them.
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { errorText } from '../../api'
import { Chevron, Plus, StatusDot } from '../../components/Icons'
import { TopBar, useShell } from '../../components/Layout'
import { SwipeRow } from '../../components/SwipeRow'
import { Pager, PagerPos, neighbours } from '../../components/Pager'
import { AgentService } from '../../gen/kagent/api/v1/agents_pb'
import { RuntimeState } from '../../gen/kagent/api/v1/runtime_pb'
import { SessionService } from '../../gen/kagent/api/v1/sessions_pb'
import { useWrite } from '../../hooks'
import { isReady, newRequestId, relTime, unwrap, type AgentCR } from '../../kagentApi'
import { rpc } from '../../rpc'
import { AgentDetails } from './AgentDetails'
import { agentDescription, useAgents } from './AgentsPage'
import { DeleteChatButton, useAgentSessions } from './sessions'
import { useBackfillTitles } from './titler'

export function useAgent(namespace: string, name: string) {
  return useQuery({
    queryKey: ['agent', namespace, name],
    queryFn: async () => unwrap<AgentCR>((await rpc(AgentService).getAgent({ ref: { namespace, name } })).agent?.resource),
  })
}

export function AgentChatsPage() {
  const { ns = '', agent = '' } = useParams()
  const navigate = useNavigate()
  const sib = neighbours((useAgents().data ?? []).map((a) => a.metadata.name), agent)
  const { toast } = useShell()
  const a = useAgent(ns, agent)
  const sessions = useAgentSessions(ns, agent, true)
  useBackfillTitles(sessions.data)
  // The agent's details card, opened by tapping its name (no link styling: found by accident). Closed when a
  // swipe moves to another agent.
  const [details, setDetails] = useState<string>()
  const create = useWrite(async () =>
    (await rpc(SessionService).createSession({ agent: { namespace: ns, name: agent }, requestId: newRequestId() })).session)

  return (
    <>
      <TopBar back="/chats" backLabel="Chats">
        <PagerPos sib={sib} what="Agent" />
      </TopBar>
      <Pager sib={sib} to={(id) => `/chats/${ns}/${id}`} ignore=".swipe-row, button:not(.title-tap), input, textarea, select">
      <section className="hero">
        <h1 className="title">
          <button type="button" className="title-tap" onClick={() => a.data && setDetails(`${ns}/${agent}`)}>{agent}</button>
        </h1>
        {a.data && agentDescription(a.data) && <p className="lede">{agentDescription(a.data)}</p>}
        {a.data && !isReady(a.data) && <p className="hint"><StatusDot tone="warn" label="Not ready" /> This agent is not ready yet.</p>}
      </section>
      <section className="section">
        <ul className="list" aria-label="Chats">
          <li>
            <button type="button" className="add-row" disabled={create.isPending}
              onClick={() => create.mutate(undefined, {
                onSuccess: (s) => s && navigate(`/chats/${ns}/${agent}/${s.id}`),
                onError: (e) => toast(errorText(e)),
              })}>
              <span className="add-slot"><Plus /></span>New chat
            </button>
          </li>
          {sessions.data?.map((s) => (
            <SwipeRow key={s.id} id={`chat-${s.id}`} actions={<DeleteChatButton id={s.id} name={s.name} />}>
              <Link className="row" to={`/chats/${ns}/${agent}/${s.id}`} draggable={false}>
                {s.state === RuntimeState.FAILED && <StatusDot tone="bad" label="Failed" />}
                <div className="row-body">
                  <span className="row-name one-line">{s.name || 'Untitled chat'}</span>
                  <span className="row-meta">{relTime(new Date(s.lastActive))}</span>
                </div>
                <Chevron />
              </Link>
            </SwipeRow>
          ))}
        </ul>
        {sessions.error && <p className="error">{errorText(sessions.error)}</p>}
      </section>
      </Pager>
      {a.data && <AgentDetails agent={a.data} open={details === `${ns}/${agent}`} onClose={() => setDetails(undefined)} />}
    </>
  )
}
