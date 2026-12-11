// The tools a template or an inline agent binds: one card per RemoteMCPServer in its namespace, with a switch
// that attaches it, tool chips that narrow it (none picked = every tool) and a Require approval switch. Each
// change saves at once; the wanted state is held until the server agrees. Bindings this screen does not edit
// (subagents, servers in other namespaces, other kinds) are left untouched and listed at the end. The forms for a
// new template or agent use it too, on their draft.
import { useEffect, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { errorText } from '../../api'
import { TopBar, useShell } from '../../components/Layout'
import { Pager, PagerPos, type Neighbours } from '../../components/Pager'
import type { ToolServer } from '../../gen/kagent/api/v1/tools_pb'
import { useWrite } from '../../hooks'
import type { ToolBinding } from '../../kagentApi'
import { bindingState, bindsServer, isRemoteMcp, splitRef, useToolServers, withBinding, type BindingState } from './tools'

export interface BindingsTarget {
  namespace: string
  tools: ToolBinding[] | undefined
  /** Writes the new tool list (on a fresh copy of the resource). */
  save?: (next: (tools: ToolBinding[] | undefined) => ToolBinding[]) => Promise<void>
  /** Instead of `save`, in a form that is saved as a whole: changes the draft's tools. */
  edit?: (next: (tools: ToolBinding[]) => ToolBinding[]) => void
}

export function BindingsEditor({ target }: { target: BindingsTarget }) {
  const servers = useToolServers()
  const mine = (servers.data ?? []).filter((s) => isRemoteMcp(s) && splitRef(s.ref).namespace === target.namespace)
  const others = (target.tools ?? []).filter((b) => !mine.some((s) => bindsServer(b, target.namespace, splitRef(s.ref))))
  return (
    <>
      <section className={target.edit ? 'field' : 'section'}>
        {target.edit ? <span className="label">MCP servers</span> : <p className="eyebrow">MCP servers in {target.namespace}</p>}
        {servers.error && <p className="error">{errorText(servers.error)}</p>}
        {servers.data && mine.length === 0 && (
          <p className="hint">No MCP servers in this namespace.{!target.edit && <> <Link className="ul" to="/tools/servers/new">Add one</Link>.</>}</p>
        )}
        <ul className="list" aria-label="MCP servers">
          {mine.map((s) => <BindingCard key={s.ref} server={s} target={target} />)}
        </ul>
      </section>
      {others.length > 0 && (
        <section className="section">
          <p className="eyebrow">Also bound (not edited here)</p>
          <ul className="list" aria-label="Other tool bindings">
            {others.map((b, i) => (
              <li key={i} className="row">
                <div className="row-body">
                  <span className="row-name te-wrap">{b.subAgent ? b.subAgent.name : b.mcp?.server.name}</span>
                  <span className="row-meta one-line">
                    {b.subAgent ? `subagent · template ${b.subAgent.templateRef?.name ?? ''}`
                      : `${b.mcp?.server.kind ?? 'RemoteMCPServer'} · ${b.mcp?.server.namespace || target.namespace}`}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  )
}

const same = (a: BindingState | null, b: BindingState | null) =>
  JSON.stringify(a && { ...a, tools: [...a.tools].sort() }) === JSON.stringify(b && { ...b, tools: [...b.tools].sort() })

function BindingCard({ server, target }: { server: ToolServer; target: BindingsTarget }) {
  const { toast } = useShell()
  const ref = splitRef(server.ref)
  const saved = bindingState(target.tools, target.namespace, ref)
  // undefined: nothing pending; otherwise the state the user asked for, shown until the server agrees.
  const [want, setWant] = useState<BindingState | null | undefined>(undefined)
  const shown = want === undefined ? saved : want
  const savedKey = JSON.stringify(saved)
  useEffect(() => {
    if (want !== undefined && same(want, saved)) setWant(undefined)
  }, [want, savedKey])
  const save = useWrite((next: BindingState | null) => target.save!((tools) => withBinding(tools, target.namespace, ref, next)))
  const set = (next: BindingState | null, done: string) => {
    if (target.edit) return target.edit((tools) => withBinding(tools, target.namespace, ref, next))
    setWant(next)
    save.mutate(next, {
      onSuccess: () => toast(done),
      onError: (e) => {
        setWant(undefined)
        toast(errorText(e))
      },
    })
  }

  const discovered = server.discoveredTools.map((t) => t.name)
  // A selected tool the server no longer offers still shows, so it can be removed.
  const names = [...discovered, ...(shown?.tools ?? []).filter((t) => !discovered.includes(t))]
  const summary = !shown ? `${discovered.length} tools`
    : shown.tools.length ? `${shown.tools.length} of ${discovered.length} tools` : `all ${discovered.length} tools`
  const about = <>
    <span className="row-name te-wrap">{ref.name}</span>
    <span className="row-meta one-line">{summary}{shown?.requireApproval ? ' · approval' : ''}</span>
  </>

  return (
    <li className="te-bind">
      <div className="te-bind-head">
        {target.edit ? <div className="row-body">{about}</div>
          : <Link className="row-body" to={`/tools/servers/${ref.namespace}/${ref.name}`}>{about}</Link>}
        <label className="switch-wrap">
          <input type="checkbox" role="switch" className="switch" checked={!!shown}
            aria-label={`${ref.name}: ${shown ? 'attached' : 'not attached'}`}
            onChange={(e) => set(e.target.checked ? { tools: [], requireApproval: false } : null, e.target.checked ? `${ref.name} attached` : `${ref.name} detached`)} />
        </label>
      </div>
      {shown && (
        <div className="te-bind-body">
          <p className="label">Tools {shown.tools.length ? '' : '· all (pick to limit)'}</p>
          {names.length === 0 ? <p className="hint">No tools discovered yet; every tool the server offers is exposed.</p> : (
            <div className="chips te-chips" role="group" aria-label={`${ref.name} tools`}>
              {names.map((t) => {
                const on = shown.tools.includes(t)
                return (
                  <button key={t} type="button" className="chip" aria-pressed={on}
                    onClick={() => {
                      const tools = on ? shown.tools.filter((x) => x !== t) : [...shown.tools, t]
                      set({ ...shown, tools }, tools.length ? `${tools.length} tool${tools.length === 1 ? '' : 's'} selected` : 'All tools')
                    }}>{t}</button>
                )
              })}
            </div>
          )}
          <label className="check te-check">
            <input type="checkbox" role="switch" className="switch" checked={shown.requireApproval}
              onChange={(e) => set({ ...shown, requireApproval: e.target.checked }, e.target.checked ? 'Approval required' : 'Approval not required')} />
            <span>Require approval</span>
          </label>
        </div>
      )}
    </li>
  )
}

/** Page frame shared by the template and inline-agent editors. */
export function BindingsPage({ title, lede, warning, error, target, facts, sib, to, what }: {
  /** Its section of the Tools list, to swipe through. */
  sib: Neighbours
  to: (name: string) => string
  what: string
  title: string
  lede: ReactNode
  warning?: string
  error?: unknown
  target?: BindingsTarget
  facts?: ReactNode
}) {
  return (
    <>
      <TopBar back="/tools" backLabel="Tools"><PagerPos sib={sib} what={what} /></TopBar>
      <Pager sib={sib} to={to} ignore="button, input, textarea, select, label">
        <section className="hero">
          <h1 className="title">{title}</h1>
          <p className="lede">{lede}</p>
          {warning && <p className="te-warn" role="note">{warning}</p>}
        </section>
        {error != null && <section className="section"><p className="error">{errorText(error)}</p></section>}
        {target && <BindingsEditor target={target} />}
        {facts && <section className="section facts">{facts}</section>}
      </Pager>
    </>
  )
}
