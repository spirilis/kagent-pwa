// One MCP server: its discovered tools (what you came for), then who binds it, then Delete. There is no Get or
// Update RPC for tool servers, so the page reads the list and editing means delete and recreate. Swipe for the
// next/previous server in the Tools list.
import { Link, useNavigate, useParams } from 'react-router'
import { errorText, useAppNamespace } from '../../api'
import { Chevron } from '../../components/Icons'
import { TopBar, useShell } from '../../components/Layout'
import { Pager, PagerPos, neighbours } from '../../components/Pager'
import { useWrite } from '../../hooks'
import { useAgents } from '../chats/AgentsPage'
import { bindsServer, deleteServer, kindOf, splitRef, useTemplates, useToolServers } from './tools'

export function ServerPage() {
  const { ns = '', name = '' } = useParams()
  const navigate = useNavigate()
  const { toast } = useShell()
  const ref = { namespace: ns, name }
  // A new server shows up once the controller has discovered it; until then, keep looking.
  const servers = useToolServers((list) => (list?.some((s) => s.ref === `${ns}/${name}`) ? false : 4_000))
  const server = servers.data?.find((s) => s.ref === `${ns}/${name}`)
  const templates = useTemplates()
  const agents = useAgents()
  const usingTemplates = (templates.data ?? []).filter((t) => t.spec.tools?.some((b) => bindsServer(b, t.metadata.namespace ?? '', ref)))
  const usingAgents = (agents.data ?? []).filter((a) => a.spec.template.inline?.tools?.some((b) => bindsServer(b, a.metadata.namespace ?? '', ref)))
  const del = useWrite(() => deleteServer(ns, name))
  const appNs = useAppNamespace()
  const sib = neighbours((servers.data ?? []).map((s) => splitRef(s.ref)).filter((r) => r.namespace === appNs).map((r) => r.name), name)

  return (
    <>
      <TopBar back="/tools" backLabel="Tools"><PagerPos sib={sib} what="MCP server" /></TopBar>
      <Pager sib={sib} to={(to) => `/tools/servers/${ns}/${to}`} ignore="button, input, textarea, select, label">
      <section className="hero">
        <h1 className="title">{name}</h1>
        <p className="lede">{server ? `${kindOf(server.groupKind)} · ` : ''}{ns}</p>
      </section>

      <section className="section">
        <p className="eyebrow">Tools</p>
        {servers.error && <p className="error">{errorText(servers.error)}</p>}
        {servers.data && !server && <p className="hint">Not discovered yet. The controller lists a server once it has connected to it; this page checks again every few seconds.</p>}
        {server && server.discoveredTools.length === 0 && <p className="hint">The server offers no tools (or discovery has not finished).</p>}
        {server && server.discoveredTools.length > 0 && (
          <ul className="list" aria-label="Discovered tools">
            {server.discoveredTools.map((t) => (
              <li key={t.name} className="row">
                <div className="row-body">
                  <span className="row-name mono te-wrap te-tool">{t.name}</span>
                  {t.description && <span className="row-desc te-clamp">{t.description}</span>}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="section">
        <p className="eyebrow">Used by</p>
        {templates.data && agents.data && usingTemplates.length + usingAgents.length === 0 && <p className="hint">No template or agent binds this server.</p>}
        {usingTemplates.length + usingAgents.length > 0 && (
          <ul className="list" aria-label="Used by">
            {usingTemplates.map((t) => {
              const n = (agents.data ?? []).filter((a) => a.metadata.namespace === t.metadata.namespace && a.spec.template.ref?.name === t.metadata.name).length
              return (
                <li key={`t/${t.metadata.namespace}/${t.metadata.name}`}>
                  <Link className="row" to={`/tools/templates/${t.metadata.namespace}/${t.metadata.name}`}>
                    <div className="row-body">
                      <span className="row-name one-line">{t.metadata.name}</span>
                      <span className="row-meta one-line">template · {t.metadata.namespace} · {n} agent{n === 1 ? '' : 's'}</span>
                    </div>
                    <Chevron />
                  </Link>
                </li>
              )
            })}
            {usingAgents.map((a) => (
              <li key={`a/${a.metadata.namespace}/${a.metadata.name}`}>
                <Link className="row" to={`/tools/agents/${a.metadata.namespace}/${a.metadata.name}`}>
                  <div className="row-body">
                    <span className="row-name one-line">{a.metadata.name}</span>
                    <span className="row-meta one-line">agent · {a.metadata.namespace}</span>
                  </div>
                  <Chevron />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="section">
        <p className="hint">To change the URL or headers, delete the server and add it again.</p>
        <div className="row-actions">
          <button type="button" className="btn btn-danger" disabled={del.isPending || !server} onClick={() => {
            const users = usingTemplates.length + usingAgents.length
            const warn = users ? ` ${users} template${users === 1 ? '' : 's'}/agent${users === 1 ? '' : 's'} still bind it.` : ''
            if (!window.confirm(`Delete the MCP server “${name}”?${warn}`)) return
            del.mutate(undefined, {
              onSuccess: () => {
                toast('MCP server deleted')
                navigate('/tools', { replace: true })
              },
              onError: (e) => toast(errorText(e)),
            })
          }}>Delete MCP server</button>
        </div>
      </section>

      <section className="section facts">
        <dl className="kv">
          <dt>ref</dt><dd className="mono">{ns}/{name}</dd>
          {server && <><dt>kind</dt><dd className="mono">{server.groupKind}</dd></>}
          {server && <><dt>tools</dt><dd>{server.discoveredTools.length}</dd></>}
        </dl>
      </section>
      </Pager>
    </>
  )
}
