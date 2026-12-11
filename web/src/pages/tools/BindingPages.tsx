// The tool editor for a shared agent template and for an agent with its own (inline) template. Each swipes
// through its own section of the Tools list.
import { Link, useParams } from 'react-router'
import { useAppNamespace } from '../../api'
import { neighbours } from '../../components/Pager'
import { useAgents } from '../chats/AgentsPage'
import { BindingsPage } from './BindingsEditor'
import { updateAgentWith, updateTemplateWith, usesTemplate, useAgent, useTemplate, useTemplates } from './tools'

export function TemplateToolsPage() {
  const { ns = '', name = '' } = useParams()
  const t = useTemplate(ns, name)
  const agents = useAgents()
  const used = (agents.data ?? []).filter((a) => usesTemplate(a, { namespace: ns, name }))
  const n = used.length
  const appNs = useAppNamespace()
  const sib = neighbours((useTemplates().data ?? []).filter((x) => x.metadata.namespace === appNs).map((x) => x.metadata.name), name)
  return (
    <BindingsPage
      sib={sib} to={(to) => `/tools/templates/${ns}/${to}`} what="Template"
      title={name}
      lede={<>Agent template · {ns} · <Link className="ul" to={`/tools/templates/${ns}/${name}/edit`}>edit</Link></>}
      warning={agents.data && n > 0 ? `Used by ${n} agent${n === 1 ? '' : 's'} — changes apply to all of them` : undefined}
      error={t.error}
      target={t.data && {
        namespace: ns,
        tools: t.data.spec.tools,
        save: (next) => updateTemplateWith(ns, name, (cur) => ({ ...cur, spec: { ...cur.spec, tools: next(cur.spec.tools) } })),
      }}
      facts={t.data && (
        <dl className="kv">
          {t.data.spec.description && <><dt>about</dt><dd>{t.data.spec.description}</dd></>}
          <dt>agents</dt>
          <dd>{n === 0 ? 'none' : used.map((a, i) => (
            <span key={a.metadata.name}>{i > 0 && ', '}<Link className="ul" to={`/chats/${ns}/${a.metadata.name}`}>{a.metadata.name}</Link></span>
          ))}</dd>
          {t.data.metadata.resourceVersion && <><dt>version</dt><dd className="mono">{t.data.metadata.resourceVersion}</dd></>}
        </dl>
      )}
    />
  )
}

export function AgentToolsPage() {
  const { ns = '', name = '' } = useParams()
  const a = useAgent(ns, name)
  const inline = a.data?.spec.template.inline
  const sib = neighbours((useAgents().data ?? []).filter((x) => x.spec.template.inline).map((x) => x.metadata.name), name)
  return (
    <BindingsPage
      sib={sib} to={(to) => `/tools/agents/${ns}/${to}`} what="Agent"
      title={name}
      lede={<>Agent · {ns} · <Link className="ul" to={`/chats/${ns}/${name}`}>chat</Link> · <Link className="ul" to={`/chats/${ns}/${name}/edit`}>edit</Link></>}
      warning={a.data && !inline ? `This agent uses the template ${a.data.spec.template.ref?.name ?? ''}; edit its tools there.` : undefined}
      error={a.error}
      target={inline && {
        namespace: ns,
        tools: inline.tools,
        save: (next) => updateAgentWith(ns, name, (cur) => {
          const own = cur.spec.template.inline
          if (!own) throw new Error('This agent no longer has its own template')
          return { ...cur, spec: { ...cur.spec, template: { ...cur.spec.template, inline: { ...own, tools: next(own.tools) } } } }
        }),
      }}
      facts={a.data && (
        <dl className="kv">
          {inline?.description && <><dt>about</dt><dd>{inline.description}</dd></>}
          {a.data.metadata.resourceVersion && <><dt>version</dt><dd className="mono">{a.data.metadata.resourceVersion}</dd></>}
        </dl>
      )}
    />
  )
}
