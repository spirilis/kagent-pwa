// An agent's details, read-only: the card that opens when the agent's name on its chats page is tapped. A native
// modal <dialog> (Escape, the back gesture, a tap outside or the X close it), about 90% of the screen, scrolling
// inside. What comes from an AgentTemplate sits in a box named after it; the Agent's own settings (harness,
// egress policies, workspace, status) sit outside it. The template is read only while the card is open.
import { useEffect, useRef, type ReactNode } from 'react'
import { Link } from 'react-router'
import { errorText } from '../../api'
import { Cross, Pencil } from '../../components/Icons'
import { condition, isReady, type AgentCR, type AgentTemplateSpec, type ArtifactSource } from '../../kagentApi'
import { useTemplate } from '../tools/tools'

export function AgentDetails({ agent, open, onClose }: { agent: AgentCR; open: boolean; onClose: () => void }) {
  const dlg = useRef<HTMLDialogElement>(null)
  const pressedOutside = useRef(false)
  useEffect(() => {
    const d = dlg.current
    if (!d) return
    if (open && !d.open) d.showModal()
    if (!open && d.open) d.close()
  }, [open])

  const outside = (e: { clientX: number; clientY: number }) => {
    const r = dlg.current!.getBoundingClientRect()
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
  }

  const ns = agent.metadata.namespace ?? ''
  const name = agent.metadata.name
  const ref = agent.spec.template?.ref?.name
  const tpl = useTemplate(ns, ref ?? '', open && !!ref)
  const spec = agent.spec
  const ready = condition(agent, 'Ready')
  const repos = spec.workspace?.repositories ?? []
  const warnings = agent.status?.warnings ?? []

  return (
    <dialog ref={dlg} className="card-dialog" aria-labelledby="agent-details-title" onClose={onClose}
      onPointerDown={(e) => (pressedOutside.current = outside(e))}
      onClick={(e) => {
        if (pressedOutside.current && outside(e)) onClose()
      }}>
      <div className="card-dialog-head">
        <div className="card-dialog-titles">
          <span className="eyebrow">Agent</span>
          <h2 id="agent-details-title" className="card-dialog-title">{name}</h2>
        </div>
        <Link className="icon-btn" to={`/chats/${ns}/${name}/edit`} aria-label={`Edit ${name}`}><Pencil size={22} /></Link>
        <button type="button" className="icon-btn" aria-label="Close agent details" onClick={onClose}><Cross size={22} /></button>
      </div>
      {open && (
        <div className="card-dialog-body">
          <dl className="kv">
            <dt>Namespace</dt><dd>{ns}</dd>
            <dt>Status</dt>
            <dd>{isReady(agent)
              ? <><span className="dot dot-ok" aria-hidden="true" /> Ready</>
              : <><span className="dot dot-warn" aria-hidden="true" /> Not ready{ready?.message ? `: ${ready.message}` : ''}</>}</dd>
            {spec.harnessRef?.name && <><dt>Harness</dt><dd>{spec.harnessRef.name}</dd></>}
            {agent.status?.latestSuccessfulRevision !== undefined && <><dt>Revision</dt><dd>{String(agent.status.latestSuccessfulRevision)}</dd></>}
          </dl>

          <Part title="Egress policies">
            {spec.egressPolicyRefs?.length ? <Tags items={spec.egressPolicyRefs.map((r) => r.name)} /> : <p className="hint">None</p>}
          </Part>
          {repos.length > 0 && <Part title="Workspace"><Tags items={repos.map((r) => r.url ?? '?')} mono /></Part>}
          {warnings.length > 0 && (
            <Part title="Warnings"><ul className="dl-warnings">{warnings.map((w, i) => <li key={i}>{w}</li>)}</ul></Part>
          )}

          {ref ? (
            <section className="tpl-box" aria-label={`From template ${ref}`}>
              <div className="tpl-box-head"><span className="eyebrow">From template</span><span className="tpl-box-name">{ref}</span></div>
              {tpl.data ? <TemplateFacts spec={tpl.data.spec} />
                : tpl.error ? <p className="error">{errorText(tpl.error)}</p>
                : <p className="hint">Loading…</p>}
            </section>
          ) : spec.template?.inline ? (
            <TemplateFacts spec={spec.template.inline} />
          ) : null}
        </div>
      )}
    </dialog>
  )
}

/** What a template (or an inline one) sets: model, prompt, tools, skills. */
export function TemplateFacts({ spec }: { spec: AgentTemplateSpec }) {
  const servers = new Map<string, { kind: string; name: string; tools: Set<string>; all: boolean; approval: Set<string>; allApproval: boolean }>()
  for (const b of spec.tools ?? []) {
    if (!b.mcp) continue
    const s = b.mcp.server
    const key = `${s.kind}/${s.namespace ?? ''}/${s.name}`
    const e = servers.get(key) ?? { kind: s.kind, name: s.namespace ? `${s.namespace}/${s.name}` : s.name, tools: new Set(), all: false, approval: new Set(), allApproval: false }
    if (b.mcp.tools?.length) b.mcp.tools.forEach((t) => e.tools.add(t))
    else e.all = true
    if (b.mcp.requireApproval) {
      if (b.mcp.tools?.length) b.mcp.tools.forEach((t) => e.approval.add(t))
      else e.allApproval = true
    }
    servers.set(key, e)
  }
  const subAgents = (spec.tools ?? []).flatMap((b) => (b.subAgent ? [b.subAgent] : []))
  const model = spec.modelConfig
  const sources = spec.promptTemplate?.dataSources ?? []

  return (
    <>
      {spec.description && <p className="lede">{spec.description}</p>}
      <dl className="kv">
        <dt>Model config</dt>
        <dd>{model ? `${model.namespace ? `${model.namespace}/` : ''}${model.name}${model.kind && model.kind !== 'ModelConfig' ? ` (${model.kind})` : ''}` : 'Default'}</dd>
        {(spec.outputSchema !== undefined || spec.outputSchemaFrom) && (
          <><dt>Output</dt><dd>{spec.outputSchemaFrom ? `Schema from ConfigMap ${spec.outputSchemaFrom.name} / ${spec.outputSchemaFrom.key}` : 'Structured (schema set)'}</dd></>
        )}
      </dl>

      <Part title="System prompt">
        {spec.systemPromptFrom
          ? <p className="hint">From ConfigMap <span className="mono">{spec.systemPromptFrom.name}</span> / key <span className="mono">{spec.systemPromptFrom.key}</span></p>
          : spec.systemPrompt
            ? <textarea className="input textarea prompt-view" readOnly value={spec.systemPrompt} aria-label="System prompt" rows={8} />
            : <p className="hint">None</p>}
        {sources.length > 0 && <Tags items={sources.map((s) => (s.alias ? `${s.alias}: ${s.name}` : s.name))} label="Prompt sources" />}
      </Part>

      <Part title="MCP servers">
        {servers.size ? (
          <ul className="dl-servers">
            {[...servers.values()].map((s) => (
              <li key={`${s.kind}/${s.name}`}>
                <span className="tag tag-strong">{s.name}</span>
                {s.kind !== 'RemoteMCPServer' && <span className="tag">{s.kind}</span>}
                <span className="hint dl-tools">{s.all ? 'All tools' : [...s.tools].join(', ')}</span>
                {(s.allApproval || s.approval.size > 0) && (
                  <span className="dl-tools"><span className="tag tag-warn">Needs approval</span> <span className="hint">{s.allApproval ? 'every tool' : [...s.approval].join(', ')}</span></span>
                )}
              </li>
            ))}
          </ul>
        ) : <p className="hint">None</p>}
      </Part>
      {subAgents.length > 0 && <Part title="Sub-agents"><Tags items={subAgents.map((s) => s.name)} /></Part>}
      {spec.skills?.length ? <Part title="Skills"><Tags items={spec.skills.map((s) => `${s.name}${where(s.source)}`)} /></Part> : null}
      {spec.plugins?.length ? (
        <Part title="Plugins"><Tags items={spec.plugins.map((p) => `${where(p.source).slice(3) || 'plugin'}${p.skills?.length ? ` (${p.skills.join(', ')})` : ''}`)} mono /></Part>
      ) : null}
    </>
  )
}

/** " · <where it comes from>", short. */
function where(s: ArtifactSource | undefined): string {
  const at = s?.oci ?? s?.git?.url ?? (s?.bucket ? `s3://${s.bucket.s3.bucket}/${s.bucket.s3.key}` : undefined)
  return at ? ` · ${at}${s?.path ? `#${s.path}` : ''}` : ''
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="dl-part">
      <h3 className="eyebrow">{title}</h3>
      {children}
    </div>
  )
}

function Tags({ items, mono, label }: { items: string[]; mono?: boolean; label?: string }) {
  return (
    <ul className="tags" aria-label={label}>
      {items.map((t, i) => <li key={i} className={mono ? 'tag mono' : 'tag'}>{t}</li>)}
    </ul>
  )
}
