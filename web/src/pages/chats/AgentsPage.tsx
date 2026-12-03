// Chats home: pick up where you left off (recent chats) first, then every agent you can talk to.
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import { errorText, useAppNamespace } from '../../api'
import { Chevron, StatusDot } from '../../components/Icons'
import { TopBar } from '../../components/Layout'
import { SwipeRow } from '../../components/SwipeRow'
import { AgentService } from '../../gen/kagent/api/v1/agents_pb'
import { SessionService } from '../../gen/kagent/api/v1/sessions_pb'
import { isReady, relTime, tsDate, unwrap, type AgentCR } from '../../kagentApi'
import { rpc } from '../../rpc'
import { DeleteChatButton } from './sessions'

/** The agents in the app's namespace. */
export function useAgents() {
  const ns = useAppNamespace()
  return useQuery({
    queryKey: ['agents'],
    queryFn: async () => {
      const r = await rpc(AgentService).listAgents({ page: { limit: 100 } })
      return r.agents.map((a) => unwrap<AgentCR>(a.resource)).filter((a): a is AgentCR => !!a)
    },
    select: (all) => all.filter((a) => a.metadata.namespace === ns),
  })
}

export const agentDescription = (a: AgentCR) => a.spec.template.inline?.description ?? ''

export function AgentsPage() {
  const agents = useAgents()
  const ns = useAppNamespace()
  const recent = useQuery({
    queryKey: ['sessions', 'recent'],
    queryFn: async () => (await rpc(SessionService).listSessions({ page: { limit: 25 } })).sessions,
    select: (all) => all.filter((s) => s.agent?.ref?.namespace === ns).slice(0, 5),
  })
  return (
    <>
      <TopBar />
      <section className="hero"><h1 className="title">Chats</h1></section>
      {(recent.data?.length ?? 0) > 0 && (
        <section className="section">
          <p className="eyebrow">Recent</p>
          <ul className="list" aria-label="Recent chats">
            {recent.data!.map((s) => {
              const ref = s.agent?.ref
              return (
                <SwipeRow key={s.id} id={`recent-${s.id}`} actions={<DeleteChatButton id={s.id} name={s.name} />}>
                  <Link className="row" to={`/chats/${ref?.namespace}/${ref?.name}/${s.id}`} draggable={false}>
                    <div className="row-body">
                      <span className="row-name one-line">{s.name || 'Untitled chat'}</span>
                      <span className="row-meta one-line">{ref?.name} · {relTime(tsDate(s.updatedAt ?? s.createdAt))}</span>
                    </div>
                    <Chevron />
                  </Link>
                </SwipeRow>
              )
            })}
          </ul>
        </section>
      )}
      <section className="section">
        <p className="eyebrow">Agents</p>
        {agents.error && <p className="error">{errorText(agents.error)}</p>}
        {agents.data?.length === 0 && <p className="hint">No agents yet.</p>}
        <ul className="list" aria-label="Agents">
          {agents.data?.map((a) => (
            <li key={`${a.metadata.namespace}/${a.metadata.name}`}>
              <Link className="row" to={`/chats/${a.metadata.namespace}/${a.metadata.name}`}>
                <StatusDot tone={isReady(a) ? 'ok' : 'warn'} label={isReady(a) ? 'Ready' : 'Not ready'} />
                <div className="row-body">
                  <span className="row-name">{a.metadata.name}</span>
                  {agentDescription(a) && <span className="row-desc one-line">{agentDescription(a)}</span>}
                  <span className="row-meta">{a.metadata.namespace}{a.spec.template.ref ? ` · template ${a.spec.template.ref.name}` : ''}</span>
                </div>
                <Chevron />
              </Link>
            </li>
          ))}
        </ul>
      </section>
    </>
  )
}
