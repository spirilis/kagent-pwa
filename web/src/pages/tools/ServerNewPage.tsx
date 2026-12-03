// A new MCP server: where it is and what it offers first, then the protocol and any headers. A header marked
// secret is stored in a Secret the controller creates next to the server; the others sit in the resource.
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { errorText, useAppNamespace } from '../../api'
import { Cross, Plus } from '../../components/Icons'
import { TopBar, useShell } from '../../components/Layout'
import { useWrite } from '../../hooks'
import { createServer, headerSecretName, serverProblems, type HeaderDraft, type ServerDraft } from './tools'

let nextId = 1

export function ServerNewPage() {
  const navigate = useNavigate()
  const { toast } = useShell()
  const ns = useAppNamespace()
  const [draft, setD] = useState<ServerDraft>({ namespace: ns, name: '', description: '', url: '', protocol: 'STREAMABLE_HTTP', headers: [] })
  // The namespace is the app's; it may arrive after the first render.
  const d = { ...draft, namespace: ns }
  const [tried, setTried] = useState(false)
  const problems = serverProblems(d)
  const shown = tried ? problems : {}
  const create = useWrite(() => createServer(d))
  const set = (patch: Partial<ServerDraft>) => setD((cur) => ({ ...cur, ...patch }))
  const setHeader = (id: number, patch: Partial<HeaderDraft>) => setD((cur) => ({ ...cur, headers: cur.headers.map((h) => (h.id === id ? { ...h, ...patch } : h)) }))
  const anySecret = d.headers.some((h) => h.secret)

  return (
    <>
      <TopBar back="/tools" backLabel="Tools" />
      <section className="hero"><h1 className="title">New MCP server</h1><p className="lede">in {ns}</p></section>
      <form className="section stack" noValidate onSubmit={(e) => {
        e.preventDefault()
        setTried(true)
        const n = Object.keys(problems).length
        if (n) {
          toast(`Fix ${n} problem${n === 1 ? '' : 's'} first`)
          return
        }
        create.mutate(undefined, {
          onSuccess: (r) => {
            toast('MCP server added')
            navigate(`/tools/servers/${r.namespace}/${r.name}`, { replace: true })
          },
          onError: (err) => toast(errorText(err)),
        })
      }}>
        <div className="field">
          <label htmlFor="srv-name">Name</label>
          <input id="srv-name" className="input mono" autoCapitalize="none" spellCheck={false} maxLength={63}
            placeholder="github-mcp" value={d.name} onChange={(e) => set({ name: e.target.value.toLowerCase() })} />
          <Problem text={shown.name} />
        </div>
        <div className="field">
          <label htmlFor="srv-desc">Description</label>
          <textarea id="srv-desc" className="input textarea te-short" rows={3} placeholder="What the server's tools do; agents read this."
            value={d.description} onChange={(e) => set({ description: e.target.value })} />
          <Problem text={shown.description} />
        </div>
        <div className="field">
          <label htmlFor="srv-url">URL</label>
          <input id="srv-url" className="input" type="url" inputMode="url" autoCapitalize="none" spellCheck={false}
            placeholder="https://mcp.example.com/mcp" value={d.url} onChange={(e) => set({ url: e.target.value })} />
          <Problem text={shown.url} />
        </div>
        <div className="field">
          <span className="label" id="srv-proto">Protocol</span>
          <div className="chips" role="group" aria-labelledby="srv-proto">
            <button type="button" className="chip te-chip" aria-pressed={d.protocol === 'STREAMABLE_HTTP'} onClick={() => set({ protocol: 'STREAMABLE_HTTP' })}>Streamable HTTP</button>
            <button type="button" className="chip te-chip" aria-pressed={d.protocol === 'SSE'} onClick={() => set({ protocol: 'SSE' })}>SSE</button>
          </div>
        </div>

        <div className="field">
          <span className="label">Headers</span>
          <ul className="list" aria-label="Headers">
            <li>
              <button type="button" className="add-row" onClick={() => setD((cur) => ({ ...cur, headers: [{ id: nextId++, name: '', value: '', secret: false }, ...cur.headers] }))}>
                <span className="add-slot"><Plus /></span>Add header
              </button>
            </li>
            {d.headers.map((h) => (
              <li key={h.id} className="te-header">
                <div className="te-header-row">
                  <input className="input mono" aria-label="Header name" placeholder="Authorization" autoCapitalize="none" spellCheck={false}
                    value={h.name} onChange={(e) => setHeader(h.id, { name: e.target.value })} />
                  <button type="button" className="icon-btn" aria-label={`Remove header ${h.name}`}
                    onClick={() => setD((cur) => ({ ...cur, headers: cur.headers.filter((x) => x.id !== h.id) }))}><Cross /></button>
                </div>
                <input className="input" aria-label={`${h.name || 'Header'} value`} placeholder="Value" autoCapitalize="none" spellCheck={false}
                  type={h.secret ? 'password' : 'text'} autoComplete="off" value={h.value} onChange={(e) => setHeader(h.id, { value: e.target.value })} />
                <label className="check">
                  <input type="checkbox" checked={h.secret} onChange={(e) => setHeader(h.id, { secret: e.target.checked })} />
                  <span>Secret (kept in a Kubernetes Secret)</span>
                </label>
                <Problem text={shown[`header-${h.id}`]} />
              </li>
            ))}
          </ul>
          <Problem text={shown.headers} />
          {anySecret && d.name.trim() && <p className="hint">Secret headers go in the Secret <span className="mono">{headerSecretName(d.name.trim())}</span>, deleted with the server.</p>}
        </div>

        <button type="submit" className="btn btn-ink btn-block" disabled={create.isPending}>Add MCP server</button>
      </form>
    </>
  )
}

export function Problem({ text }: { text?: string }) {
  return text ? <p className="te-problem" role="alert">{text}</p> : null
}
