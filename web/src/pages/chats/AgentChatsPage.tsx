// One agent's chats: "New chat" is the first row, then the chats (swipe one left to delete it).
import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from 'react-router'
import { errorText } from '../../api'
import { Chevron, Plus, StatusDot } from '../../components/Icons'
import { TopBar, useShell } from '../../components/Layout'
import { SwipeRow } from '../../components/SwipeRow'
import { AgentService } from '../../gen/kagent/api/v1/agents_pb'
import { RuntimeState } from '../../gen/kagent/api/v1/runtime_pb'
import { SessionService } from '../../gen/kagent/api/v1/sessions_pb'
import { useWrite } from '../../hooks'
import { isReady, newRequestId, relTime, tsDate, unwrap, type AgentCR } from '../../kagentApi'
import { rpc } from '../../rpc'
import { agentDescription } from './AgentsPage'
import { DeleteChatButton, useAgentSessions } from './sessions'

export function useAgent(namespace: string, name: string) {
  return useQuery({
    queryKey: ['agent', namespace, name],
    queryFn: async () => unwrap<AgentCR>((await rpc(AgentService).getAgent({ ref: { namespace, name } })).agent?.resource),
  })
}

export function AgentChatsPage() {
  const { ns = '', agent = '' } = useParams()
  const navigate = useNavigate()
  const { toast } = useShell()
  const a = useAgent(ns, agent)
  const sessions = useAgentSessions(ns, agent)
  const create = useWrite(async () =>
    (await rpc(SessionService).createSession({ agent: { namespace: ns, name: agent }, requestId: newRequestId() })).session)

  return (
    <>
      <TopBar back="/chats" backLabel="Chats" />
      <section className="hero">
        <h1 className="title">{agent}</h1>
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
                  <span className="row-meta">{relTime(tsDate(s.updatedAt ?? s.createdAt))}</span>
                </div>
                <Chevron />
              </Link>
            </SwipeRow>
          ))}
        </ul>
        {sessions.error && <p className="error">{errorText(sessions.error)}</p>}
      </section>
    </>
  )
}
