// Agent templates, kept off the Chats home behind one row: the list (new first), and one template's page: what
// it sets, who uses it, then Edit, Tools and Delete. A template is deleted only when nothing uses it.
import { Link, useNavigate, useParams } from 'react-router'
import { errorText, useAppNamespace } from '../../api'
import { Chevron, Plus, Trash } from '../../components/Icons'
import { TopBar, useShell } from '../../components/Layout'
import { EditItem, RowMenu } from '../../components/RowMenu'
import { useWrite } from '../../hooks'
import { TemplateFacts } from '../chats/AgentDetails'
import { useAgents } from '../chats/AgentsPage'
import { boundServers, deleteUnusedTemplate, templateUsers, usedBy, usesTemplate, useTemplate, useTemplates } from '../tools/tools'

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

export const TEMPLATES = '/chats/templates'

/** Deleting a template: who uses it (undefined while that is not known), and the write, which asks first. */
function useDeleteTemplate(namespace: string, name: string, onDeleted?: () => void) {
  const { toast } = useShell()
  // Every agent, the hidden titler too.
  const agents = useAgents(true)
  const templates = useTemplates()
  const users = agents.data && templates.data ? templateUsers(agents.data, templates.data, { namespace, name }) : undefined
  const del = useWrite(() => deleteUnusedTemplate(namespace, name))
  return {
    users,
    blocked: !users || users.length > 0 || del.isPending,
    ask: () => {
      if (!window.confirm(`Delete the agent template “${name}”?`)) return
      del.mutate(undefined, {
        onSuccess: () => {
          toast('Agent template deleted')
          onDeleted?.()
        },
        onError: (e) => toast(errorText(e)),
      })
    },
  }
}

/** Delete in a template row's ⋮ menu: off, with the reason under it, while something uses the template. */
export function DeleteTemplateItem({ namespace, name }: { namespace: string; name: string }) {
  const d = useDeleteTemplate(namespace, name)
  return (
    <>
      <button type="button" className="row-menu-item row-menu-danger" aria-label={`Delete agent template ${name}`} disabled={d.blocked} onClick={d.ask}>
        <Trash />Delete
      </button>
      {!!d.users?.length && <p className="row-menu-note">{usedBy(d.users)}</p>}
    </>
  )
}

export function TemplatesPage() {
  const ns = useAppNamespace()
  const all = useTemplates()
  const agents = useAgents(true)
  const templates = all.data?.filter((t) => t.metadata.namespace === ns)
  return (
    <>
      <TopBar back="/chats" backLabel="Chats" />
      <section className="hero">
        <h1 className="title">Agent templates</h1>
        <p className="lede">Setups that agents share. Change one and every agent made from it follows.</p>
      </section>
      <section className="section">
        {all.error && <p className="error">{errorText(all.error)}</p>}
        <ul className="list" aria-label="Agent templates">
          <li>
            <Link className="add-row" to={`${TEMPLATES}/new`}><span className="add-slot"><Plus /></span>New agent template</Link>
          </li>
          {templates?.map((t) => {
            const name = t.metadata.name
            const used = (agents.data ?? []).filter((a) => usesTemplate(a, t.metadata)).length
            return (
              <li key={name} className="menu-row">
                <Link className="row" to={`${TEMPLATES}/${ns}/${name}`}>
                  <div className="row-body">
                    <span className="row-name one-line">{name}</span>
                    {t.spec.description && <span className="row-desc one-line">{t.spec.description}</span>}
                    <span className="row-meta one-line">
                      {plural(boundServers(t.spec.tools, ns).length, 'server')}{agents.data ? ` · used by ${plural(used, 'agent')}` : ''}
                    </span>
                  </div>
                </Link>
                <RowMenu label={name}>
                  <EditItem label={name} to={`${TEMPLATES}/${ns}/${name}/edit`} />
                  <DeleteTemplateItem namespace={ns} name={name} />
                </RowMenu>
              </li>
            )
          })}
        </ul>
        {templates?.length === 0 && <p className="hint">No agent templates yet.</p>}
      </section>
    </>
  )
}

export function TemplatePage() {
  const { ns = '', name = '' } = useParams()
  const navigate = useNavigate()
  const t = useTemplate(ns, name)
  const d = useDeleteTemplate(ns, name, () => navigate(TEMPLATES, { replace: true }))
  const agents = useAgents(true)
  const made = (agents.data ?? []).filter((a) => usesTemplate(a, { namespace: ns, name }))
  return (
    <>
      <TopBar back={TEMPLATES} backLabel="Agent templates" />
      <section className="hero">
        <h1 className="title">{name}</h1>
        <p className="lede">Agent template in {ns}</p>
      </section>
      <section className="section tpl-view">
        {t.error ? <p className="error">{errorText(t.error)}</p> : t.data ? <TemplateFacts spec={t.data.spec} /> : <p className="hint">Loading…</p>}
      </section>
      <section className="section">
        <p className="eyebrow">Agents made from it</p>
        {agents.error && <p className="error">{errorText(agents.error)}</p>}
        {agents.data && made.length === 0 && <p className="hint">None.</p>}
        {made.length > 0 && (
          <ul className="list" aria-label="Agents made from it">
            {made.map((a) => (
              <li key={a.metadata.name}>
                <Link className="row" to={`/chats/${ns}/${a.metadata.name}`}>
                  <div className="row-body"><span className="row-name one-line">{a.metadata.name}</span></div>
                  <Chevron />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
      {t.data && (
        <section className="section">
          <div className="row-actions">
            <Link className="btn" to={`${TEMPLATES}/${ns}/${name}/edit`}>Edit</Link>
            <Link className="btn" to={`/tools/templates/${ns}/${name}`}>Tools</Link>
            <button type="button" className="btn btn-danger" disabled={d.blocked} onClick={d.ask}>Delete agent template</button>
          </div>
          {!!d.users?.length && <p className="hint">{usedBy(d.users)}: it can be deleted once nothing uses it.</p>}
        </section>
      )}
    </>
  )
}
