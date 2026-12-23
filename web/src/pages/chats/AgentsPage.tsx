// Chats home: pick up where you left off (recent chats) first, then every agent you can talk to, then + New (an
// agent or an agent template), then the way to the agent templates, which have a page of their own.
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { errorText, useAppNamespace, useInfo } from '../../api'
import { Chevron, Plus, StatusDot } from '../../components/Icons'
import { TopBar, useShell } from '../../components/Layout'
import { Choice, ChoiceDialog } from '../../components/ChoiceDialog'
import { DeleteItem, EditItem, RowMenu } from '../../components/RowMenu'
import { AgentService } from '../../gen/kagent/api/v1/agents_pb'
import { useWrite } from '../../hooks'
import { isReady, relTime, type AgentCR } from '../../kagentApi'
import { rpc } from '../../rpc'
import { useSchedules } from '../schedules/schedules'
import { listAgents } from '../tools/tools'
import { DeleteChatItem, WaitingFlag, useRecentChats } from './sessions'
import { useBackfillTitles, useHiddenAgent } from './titler'

/** The agents in the app's namespace, without the titler agent unless Me shows it (or `all` asks for it). */
export function useAgents(all = false) {
  const ns = useAppNamespace()
  const hidden = useHiddenAgent()
  return useQuery({
    queryKey: ['agents'],
    queryFn: listAgents,
    select: (found) => found.filter((a) => a.metadata.namespace === ns && (all || a.metadata.name !== hidden)),
    // A new agent is not ready at once.
    refetchInterval: (q) => (q.state.data?.some((a) => a.metadata.namespace === ns && !isReady(a)) ? 10_000 : false),
  })
}

export const agentDescription = (a: AgentCR) => a.spec.template.inline?.description ?? ''

export function AgentsPage() {
  const agents = useAgents()
  const recent = useRecentChats(true)
  useBackfillTitles(recent.data)
  const navigate = useNavigate()
  const [asking, setAsking] = useState(false)
  const hasGenerator = !!useInfo().data?.titlerAgent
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
                <li key={s.id} className="menu-row">
                  <Link className="row" to={`/chats/${ref?.namespace}/${ref?.name}/${s.id}?from=recent`} draggable={false}>
                    <div className="row-body">
                      <span className="row-name one-line">{s.name || 'Untitled chat'}</span>
                      <WaitingFlag chat={s} />
                      <span className="row-meta one-line">{ref?.name} · {relTime(new Date(s.lastActive))}</span>
                    </div>
                  </Link>
                  <RowMenu label={s.name || 'Untitled chat'}><DeleteChatItem id={s.id} name={s.name} /></RowMenu>
                </li>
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
            <li key={`${a.metadata.namespace}/${a.metadata.name}`} className="menu-row">
              <Link className="row" to={`/chats/${a.metadata.namespace}/${a.metadata.name}`}>
                <StatusDot tone={isReady(a) ? 'ok' : 'warn'} label={isReady(a) ? 'Ready' : 'Not ready'} />
                <div className="row-body">
                  <span className="row-name">{a.metadata.name}</span>
                  {agentDescription(a) && <span className="row-desc one-line">{agentDescription(a)}</span>}
                  <span className="row-meta">{a.metadata.namespace}{a.spec.template.ref ? ` · template ${a.spec.template.ref.name}` : ''}</span>
                </div>
              </Link>
              <RowMenu label={a.metadata.name}>
                <EditItem label={a.metadata.name} to={`/chats/${a.metadata.namespace}/${a.metadata.name}/edit`} />
                <DeleteAgentItem agent={a} />
              </RowMenu>
            </li>
          ))}
          <li>
            <button type="button" className="add-row" onClick={() => setAsking(true)}><span className="add-slot"><Plus /></span>New</button>
          </li>
        </ul>
        <ul className="list">
          <li>
            <Link className="row" to="/chats/templates">
              <div className="row-body">
                <span className="row-name">Agent templates</span>
                <span className="row-meta">Setups that agents share</span>
              </div>
              <Chevron />
            </Link>
          </li>
        </ul>
      </section>
      <ChoiceDialog open={asking} title="What would you like to make?" onClose={() => setAsking(false)}>
        {hasGenerator && (
          <Choice title="Generate with AI" hint="Describe an agent; AI drafts it, its tools and egress" onClick={() => navigate('/chats/generate-agent')} />
        )}
        <Choice title="Agent" hint="Something to chat with" onClick={() => navigate('/chats/new-agent')} />
        <Choice title="Agent template" hint="A setup that agents can share" onClick={() => navigate('/chats/new-template')} />
      </ChoiceDialog>
    </>
  )
}

/** Delete in an agent row's ⋮ menu. */
function DeleteAgentItem({ agent }: { agent: AgentCR }) {
  const { namespace, name } = agent.metadata
  const { toast } = useShell()
  const schedules = useSchedules()
  const titler = useInfo().data?.titlerAgent === name
  const del = useWrite(() => rpc(AgentService).deleteAgent({ ref: { namespace, name } }))
  const question = () => {
    const used = (schedules.data ?? []).filter((s) => s.agent?.name === name).map((s) => s.config?.name || 'Untitled')
    return [
      `Delete the agent “${name}”?`,
      'Its chats and egress policies stay.',
      used.length > 0 && `These schedules use it: ${used.join(', ')}.`,
      titler && 'It writes chat titles and drafts new agents.',
    ].filter(Boolean).join(' ')
  }
  return (
    <DeleteItem label={`agent ${name}`} question={question} disabled={del.isPending}
      onDelete={() => del.mutate(undefined, { onSuccess: () => toast('Agent deleted'), onError: (e) => toast(errorText(e)) })} />
  )
}
