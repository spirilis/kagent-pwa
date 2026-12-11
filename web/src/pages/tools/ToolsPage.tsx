// Tools home: MCP servers (add first), then the agent templates and the agents with inline templates that
// bind them. Each row opens its own screen.
import { Link } from 'react-router'
import { errorText, useAppNamespace } from '../../api'
import { Chevron, Plus } from '../../components/Icons'
import { TopBar, useShell } from '../../components/Layout'
import { DeleteItem, EditItem, RowMenu } from '../../components/RowMenu'
import { useWrite } from '../../hooks'
import type { AgentTemplateCR, ToolBinding } from '../../kagentApi'
import { deleteTemplate } from '../agents/create'
import { useAgents } from '../chats/AgentsPage'
import { boundServers, kindOf, splitRef, usesTemplate, useTemplates, useToolServers } from './tools'

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export function ToolsPage() {
  // Everything happens in the app's one namespace.
  const ns = useAppNamespace()
  const allServers = useToolServers()
  const allTemplates = useTemplates()
  const agents = useAgents()
  const servers = { ...allServers, data: allServers.data?.filter((s) => splitRef(s.ref).namespace === ns) }
  const templates = { ...allTemplates, data: allTemplates.data?.filter((t) => t.metadata.namespace === ns) }
  const inline = (agents.data ?? []).filter((a) => a.spec.template.inline)
  return (
    <>
      <TopBar />
      <section className="hero"><h1 className="title">Tools</h1></section>

      <section className="section">
        <p className="eyebrow">MCP servers</p>
        <ul className="list" aria-label="MCP servers">
          <li>
            <Link className="add-row" to="/tools/servers/new"><span className="add-slot"><Plus /></span>Add MCP server</Link>
          </li>
          {servers.data?.map((s) => {
            const { namespace, name } = splitRef(s.ref)
            const kind = kindOf(s.groupKind)
            return (
              <li key={s.ref}>
                <Link className="row" to={`/tools/servers/${namespace}/${name}`}>
                  <div className="row-body">
                    <span className="row-name one-line">{name}</span>
                    <span className="row-meta one-line">
                      {plural(s.discoveredTools.length, 'tool')} · {namespace}{kind !== 'RemoteMCPServer' ? ` · ${kind}` : ''}
                    </span>
                  </div>
                  <Chevron />
                </Link>
              </li>
            )
          })}
        </ul>
        {servers.error && <p className="error">{errorText(servers.error)}</p>}
        {servers.data?.length === 0 && <p className="hint">No MCP servers yet.</p>}
      </section>

      <section className="section">
        <p className="eyebrow">Agent templates</p>
        {templates.error && <p className="error">{errorText(templates.error)}</p>}
        {templates.data?.length === 0 && <p className="hint">No agent templates.</p>}
        {(templates.data?.length ?? 0) > 0 && (
          <ul className="list" aria-label="Agent templates">
            {templates.data!.map((t) => {
              const ns = t.metadata.namespace ?? ''
              const used = (agents.data ?? []).filter((a) => usesTemplate(a, t.metadata)).length
              return (
                <li key={`${ns}/${t.metadata.name}`} className="menu-row">
                  <Link className="row" to={`/tools/templates/${ns}/${t.metadata.name}`}>
                    <div className="row-body">
                      <span className="row-name one-line">{t.metadata.name}</span>
                      {t.spec.description && <span className="row-desc one-line">{t.spec.description}</span>}
                      <span className="row-meta one-line">
                        {ns} · {plural(boundServers(t.spec.tools, ns).length, 'server')} · used by {plural(used, 'agent')}
                      </span>
                    </div>
                  </Link>
                  <RowMenu label={t.metadata.name}>
                    <EditItem label={t.metadata.name} to={`/tools/templates/${ns}/${t.metadata.name}/edit`} />
                    <DeleteTemplateItem template={t} />
                  </RowMenu>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      <section className="section">
        <p className="eyebrow">Agents with their own tools</p>
        {agents.error && <p className="error">{errorText(agents.error)}</p>}
        {agents.data && inline.length === 0 && <p className="hint">Every agent uses a shared template.</p>}
        {inline.length > 0 && (
          <ul className="list" aria-label="Agents with their own tools">
            {inline.map((a) => {
              const ns = a.metadata.namespace ?? ''
              return (
                <li key={`${ns}/${a.metadata.name}`}>
                  <Link className="row" to={`/tools/agents/${ns}/${a.metadata.name}`}>
                    <div className="row-body">
                      <span className="row-name one-line">{a.metadata.name}</span>
                      {a.spec.template.inline?.description && <span className="row-desc one-line">{a.spec.template.inline.description}</span>}
                      <span className="row-meta one-line">{ns} · {plural(boundServers(a.spec.template.inline?.tools, ns).length, 'server')}</span>
                    </div>
                    <Chevron />
                  </Link>
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </>
  )
}

/** Delete in a template row's ⋮ menu. */
function DeleteTemplateItem({ template }: { template: AgentTemplateCR }) {
  const { namespace = '', name } = template.metadata
  const { toast } = useShell()
  const agents = useAgents(true)
  const templates = useTemplates()
  const del = useWrite(() => deleteTemplate(namespace, name))
  const question = () => {
    const asSubAgent = (tools: ToolBinding[] | undefined) => !!tools?.some((b) => b.subAgent?.templateRef?.name === name)
    const users = [
      ...(agents.data ?? []).filter((a) => usesTemplate(a, template.metadata) || asSubAgent(a.spec.template.inline?.tools)).map((a) => a.metadata.name),
      ...(templates.data ?? []).filter((t) => t.metadata.namespace === namespace && asSubAgent(t.spec.tools)).map((t) => `${t.metadata.name} (template)`),
    ]
    return `Delete the agent template “${name}”?${users.length ? ` Still used by ${users.join(', ')}: what is running keeps running, but can no longer be updated.` : ''}`
  }
  return (
    <DeleteItem label={`agent template ${name}`} question={question} disabled={del.isPending}
      onDelete={() => del.mutate(undefined, { onSuccess: () => toast('Agent template deleted'), onError: (e) => toast(errorText(e)) })} />
  )
}
