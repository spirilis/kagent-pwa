// AI agent generator: describe an agent in plain English, review and refine the drafted
// Agent CRD + RemoteMCPServer connections (and new ones if an MCP URL was given) + EgressPolicy,
// fill in any credentials, and create all resources in one click.
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { Link, useNavigate } from 'react-router'
import { api, errorText, useAppNamespace, useInfo, type GenEvent } from '../../api'
import { Cross, Plus } from '../../components/Icons'
import { TopBar, useShell } from '../../components/Layout'
import { useWrite } from '../../hooks'
import { DestinationsEditor } from '../egress/PolicyForm'
import { usePolicies, type PolicyDraft } from '../egress/egress'
import { BindingsEditor } from '../tools/BindingsEditor'
import { Problem } from '../tools/ServerNewPage'
import { headerSecretName, isRemoteMcp, splitRef, useToolServers, type HeaderDraft } from '../tools/tools'
import { GeneratorFeedDialog } from './GeneratorFeedDialog'
import { firstModel, useHarnesses, useModelConfigs } from './create'
import {
  buildCreatePayload,
  buildPreviewJson,
  draftToEditorState,
  editorStateToDraft,
  emptyGeneratedServer,
  generatorProblems,
  mergePreservedSecrets,
  newHeaderDraft,
  type GeneratedServerEntry,
  type GeneratorEditorState,
} from './generate'

export function AgentGeneratePage() {
  const navigate = useNavigate()
  const { toast } = useShell()
  const info = useInfo().data
  const ns = useAppNamespace()
  const manualEnabled = !!info?.manualSecrets
  const harnesses = useHarnesses()
  const models = useModelConfigs()
  const policies = (usePolicies().data ?? []).filter((p) => p.metadata.namespace === ns).map((p) => p.metadata.name)
  const existingServerNames = (useToolServers().data ?? [])
    .filter((s) => isRemoteMcp(s) && splitRef(s.ref).namespace === ns)
    .map((s) => splitRef(s.ref).name)

  const [prompt, setPrompt] = useState('')
  const [refineText, setRefineText] = useState('')
  const [editor, setEditor] = useState<GeneratorEditorState | null>(null)
  const [tried, setTried] = useState(false)

  const [feedOpen, setFeedOpen] = useState(false)
  const [feedMode, setFeedMode] = useState<'generate' | 'refine'>('generate')
  const [feedRunning, setFeedRunning] = useState(false)
  const [feedPrompt, setFeedPrompt] = useState('')
  const [feedEvents, setFeedEvents] = useState<GenEvent[]>([])
  const [feedError, setFeedError] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const lastReqRef = useRef<{ prompt: string; current: GeneratorEditorState | null } | null>(null)

  useEffect(() => () => { abortRef.current?.abort() }, [])

  const runGenerate = (reqPrompt: string, current: GeneratorEditorState | null) => {
    abortRef.current?.abort()
    const ac = new AbortController()
    abortRef.current = ac
    lastReqRef.current = { prompt: reqPrompt, current }
    setFeedMode(current ? 'refine' : 'generate')
    setFeedPrompt(reqPrompt)
    setFeedEvents([])
    setFeedError(null)
    setFeedRunning(true)
    setFeedOpen(true)

    api.generateAgentStream(
      {
        prompt: reqPrompt,
        ...(current ? { draft: editorStateToDraft(current) } : {}),
      },
      (ev) => {
        if (ac.signal.aborted) return
        setFeedEvents((cur) => [...cur, ev])
      },
      ac.signal,
    ).then(
      (res) => {
        if (ac.signal.aborted) return
        const next = draftToEditorState(res.draft, res.warnings ?? [], ns, manualEnabled)
        setEditor(current ? mergePreservedSecrets(next, current) : next)
        setTried(false)
        setFeedRunning(false)
        setFeedOpen(false)
        if (current) {
          setRefineText('')
          toast('Draft updated')
        }
      },
      (err) => {
        if (ac.signal.aborted) return
        setFeedRunning(false)
        setFeedError(errorText(err))
      },
    )
  }

  const cancelFeed = () => {
    abortRef.current?.abort()
    abortRef.current = null
    setFeedRunning(false)
    setFeedOpen(false)
  }

  const closeFeed = () => {
    setFeedOpen(false)
    setFeedError(null)
  }

  const retryFeed = () => {
    const last = lastReqRef.current
    if (last) runGenerate(last.prompt, last.current)
  }

  const feedDialog = (
    <GeneratorFeedDialog
      open={feedOpen}
      mode={feedMode}
      running={feedRunning}
      titlerAgent={info?.titlerAgent}
      promptText={feedPrompt}
      events={feedEvents}
      error={feedError}
      onCancel={cancelFeed}
      onClose={closeFeed}
      onRetry={retryFeed}
    />
  )

  const create = useWrite((payload: ReturnType<typeof buildCreatePayload>) => api.createAgent(payload))

  if (info && !info.titlerAgent) {
    return (
      <>
        <TopBar back="/chats" backLabel="Chats" />
        <section className="hero">
          <h1 className="title">Generate agent</h1>
          <p className="lede">The AI agent generator uses the titler agent, which is not configured on this server.</p>
        </section>
        <section className="section">
          <Link className="btn btn-ink btn-block" to="/chats/new-agent">Create an agent manually</Link>
        </section>
      </>
    )
  }

  // Stage 1: initial natural-language prompt.
  if (!editor) {
    return (
      <>
        <TopBar back="/chats" backLabel="Chats" />
        <section className="hero">
          <h1 className="title">Generate agent</h1>
          <p className="lede">
            Describe what the agent should do. {info?.titlerAgent || 'The helper agent'} drafts the Agent,
            connects RemoteMCPServers (creating new ones if you include an MCP URL), and builds its EgressPolicy.
          </p>
        </section>
        <form
          className="section stack"
          onSubmit={(e) => {
            e.preventDefault()
            const trimmed = prompt.trim()
            if (!trimmed) return toast('Describe what the agent should do first')
            runGenerate(trimmed, null)
          }}
        >
          <div className="field">
            <label htmlFor="gen-prompt">What should this agent do?</label>
            <textarea
              id="gen-prompt"
              className="input textarea"
              rows={6}
              maxLength={8000}
              placeholder="e.g. An on-call assistant using grafana-mcp and a custom MCP at https://mcp.docs.example.com/mcp, allowed to call https://api.docs.example.com with a Bearer API token."
              value={prompt}
              disabled={feedRunning}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </div>
          <button type="submit" className="btn btn-ink btn-block" disabled={feedRunning || !prompt.trim()}>
            {feedRunning ? 'Generating…' : 'Generate draft'}
          </button>
          <Link className="btn btn-block" to="/chats/new-agent">Set up manually instead</Link>
        </form>
        {feedDialog}
      </>
    )
  }

  // Stage 2: dedicated review & refine screen.
  const model = editor.template.model || firstModel(models.data)
  const effectivePolicy: PolicyDraft = { ...editor.policy, namespace: ns }
  const setPolicy: Dispatch<SetStateAction<PolicyDraft>> = (update) =>
    setEditor((cur) => {
      if (!cur) return cur
      const curPol = { ...cur.policy, namespace: ns }
      const nextPol = typeof update === 'function' ? update(curPol) : update
      return { ...cur, policy: nextPol }
    })

  const problems = generatorProblems(editor, model, existingServerNames)
  const shownAgent = tried ? problems.agent : {}
  const shownPolicy = tried ? problems.policy : undefined
  const busy = feedRunning || create.isPending

  const ruleNoteEntries = editor.policy.destinations.flatMap((d) =>
    d.rules.filter((r) => editor.ruleNotes[r.id]).map((r) => ({ id: r.id, origin: d.origin, header: r.header, note: editor.ruleNotes[r.id] })),
  )

  const setServer = (id: number, update: (s: GeneratedServerEntry) => GeneratedServerEntry) =>
    setEditor((cur) => (cur ? { ...cur, newServers: cur.newServers.map((s) => (s.id === id ? update(s) : s)) } : cur))

  return (
    <>
      <TopBar back="/chats" backLabel="Chats" />
      <section className="hero">
        <h1 className="title">Review draft</h1>
        <p className="lede">in {ns}</p>
      </section>

      <div className="section stack">
        {editor.summary && (
          <div className="gen-summary" role="status">
            <p>{editor.summary}</p>
          </div>
        )}
        {editor.warnings.map((w, i) => (
          <p key={i} className="te-warn" role="note">{w}</p>
        ))}

        <form
          className="te-card gen-refine"
          aria-label="Refine with AI"
          onSubmit={(e) => {
            e.preventDefault()
            const trimmed = refineText.trim()
            if (!trimmed || busy) return
            runGenerate(trimmed, editor)
          }}
        >
          <label htmlFor="gen-refine-input" className="label">Refine with AI</label>
          <div className="gen-refine-row">
            <input
              id="gen-refine-input"
              className="input"
              placeholder="e.g. also allow https://status.example.com and require approval"
              value={refineText}
              disabled={busy}
              onChange={(e) => setRefineText(e.target.value)}
            />
            <button type="submit" className="btn btn-ink" disabled={busy || !refineText.trim()}>
              {feedRunning ? 'Refining…' : 'Refine'}
            </button>
          </div>
        </form>
      </div>

      <form
        className="section stack"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          setTried(true)
          if (problems.count) return toast(`Fix ${problems.count} problem${problems.count === 1 ? '' : 's'} first`)
          const payload = buildCreatePayload({ ...editor, policy: effectivePolicy }, model)
          create.mutate(payload, {
            onSuccess: (r) => {
              const extras = [
                r.egressPolicy ? `egress policy ${r.egressPolicy}` : '',
                r.mcpServers?.length ? `${r.mcpServers.length} MCP server${r.mcpServers.length === 1 ? '' : 's'}` : '',
              ].filter(Boolean)
              toast(extras.length ? `Agent created, with ${extras.join(' and ')}` : 'Agent created')
              navigate(`/chats/${r.namespace}/${r.name}`, { replace: true })
            },
            onError: (err) => toast(errorText(err)),
          })
        }}
      >
        <div className="te-card">
          <p className="eyebrow">Agent</p>
          <div className="field">
            <label htmlFor="gen-agent-name">Name</label>
            <input
              id="gen-agent-name"
              className="input mono"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={63}
              value={editor.name}
              disabled={busy}
              onChange={(e) => setEditor((cur) => (cur ? { ...cur, name: e.target.value.toLowerCase() } : cur))}
            />
            <Problem text={shownAgent.name} />
          </div>
          <div className="field">
            <label htmlFor="gen-agent-desc">Description</label>
            <input
              id="gen-agent-desc"
              className="input"
              value={editor.template.description}
              disabled={busy}
              onChange={(e) =>
                setEditor((cur) => (cur ? { ...cur, template: { ...cur.template, description: e.target.value } } : cur))
              }
            />
          </div>
          <div className="field">
            <label htmlFor="gen-agent-prompt">System prompt</label>
            <textarea
              id="gen-agent-prompt"
              className="input textarea"
              rows={6}
              value={editor.template.systemPrompt}
              disabled={busy}
              onChange={(e) =>
                setEditor((cur) => (cur ? { ...cur, template: { ...cur.template, systemPrompt: e.target.value } } : cur))
              }
            />
          </div>
          <div className="te-pair">
            <div className="field">
              <label htmlFor="gen-agent-model">Model</label>
              <select
                id="gen-agent-model"
                className="input"
                value={model}
                disabled={busy}
                onChange={(e) =>
                  setEditor((cur) => (cur ? { ...cur, template: { ...cur.template, model: e.target.value } } : cur))
                }
              >
                {!models.data?.length && !model && <option value="">{models.isPending ? 'Loading…' : 'No model configs'}</option>}
                {model && !models.data?.includes(model) && <option value={model}>{model}</option>}
                {models.data?.map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
              <Problem text={shownAgent.model} />
            </div>
            <div className="field">
              <label htmlFor="gen-agent-harness">Harness</label>
              <select
                id="gen-agent-harness"
                className="input"
                value={editor.harness}
                disabled={busy}
                onChange={(e) => setEditor((cur) => (cur ? { ...cur, harness: e.target.value } : cur))}
              >
                {!editor.harness && <option value="">{harnesses.isPending ? 'Loading…' : 'Choose…'}</option>}
                {editor.harness && !harnesses.data?.includes(editor.harness) && (
                  <option value={editor.harness}>{editor.harness}</option>
                )}
                {harnesses.data?.map((h) => <option key={h} value={h}>{h}</option>)}
              </select>
              <Problem text={shownAgent.harness} />
            </div>
          </div>
        </div>

        <fieldset className="fields" disabled={busy}>
          <div className="stack">
            <p className="eyebrow">New MCP servers</p>
            <button
              type="button"
              className="add-row te-add"
              onClick={() =>
                setEditor((cur) => (cur ? { ...cur, newServers: [emptyGeneratedServer(ns), ...cur.newServers] } : cur))
              }
            >
              <span className="add-slot"><Plus /></span>Add MCP server
            </button>
            {editor.newServers.map((entry, idx) => (
              <NewServerCard
                key={entry.id}
                entry={entry}
                index={idx}
                problems={tried ? problems.servers[entry.id] : undefined}
                onChange={(update) => setServer(entry.id, update)}
                onRemove={() =>
                  setEditor((cur) => (cur ? { ...cur, newServers: cur.newServers.filter((x) => x.id !== entry.id) } : cur))
                }
              />
            ))}
          </div>
        </fieldset>

        <fieldset className="fields" disabled={busy}>
          <BindingsEditor
            target={{
              namespace: ns,
              tools: editor.template.tools,
              edit: (change) =>
                setEditor((cur) =>
                  cur ? { ...cur, template: { ...cur.template, tools: change(cur.template.tools) } } : cur,
                ),
            }}
          />
        </fieldset>

        <div className="field">
          <span className="label" id="gen-egress-label">Egress policies</span>
          <div className="chips" role="group" aria-labelledby="gen-egress-label">
            {[...policies, ...editor.existingPolicies.filter((n) => !policies.includes(n))].map((n) => {
              const on = editor.existingPolicies.includes(n)
              return (
                <button
                  key={n}
                  type="button"
                  className="chip te-chip chip-wrap"
                  aria-pressed={on}
                  disabled={busy}
                  onClick={() =>
                    setEditor((cur) =>
                      cur
                        ? {
                            ...cur,
                            existingPolicies: on
                              ? cur.existingPolicies.filter((x) => x !== n)
                              : [...cur.existingPolicies, n],
                          }
                        : cur,
                    )
                  }
                >
                  {n}
                </button>
              )
            })}
            <button
              type="button"
              className="chip te-chip"
              aria-pressed={editor.withNewPolicy}
              disabled={busy}
              onClick={() => setEditor((cur) => (cur ? { ...cur, withNewPolicy: !cur.withNewPolicy } : cur))}
            >
              + New policy
            </button>
          </div>
          <Problem text={shownAgent.egress} />
        </div>

        {editor.withNewPolicy && (
          <div className="stack" role="group" aria-label="New egress policy">
            <div className="field">
              <label htmlFor="gen-policy-name">New policy's name (optional)</label>
              <input
                id="gen-policy-name"
                className="input mono"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={63}
                placeholder={editor.name || "the agent's name"}
                disabled={busy}
                value={editor.policy.name}
                onChange={(e) =>
                  setEditor((cur) =>
                    cur ? { ...cur, policy: { ...cur.policy, name: e.target.value.toLowerCase() } } : cur,
                  )
                }
              />
              <p className="hint">Left blank, it is named after the agent, with -1, -2… added if that is taken.</p>
            </div>
            {ruleNoteEntries.map((n) => (
              <p key={n.id} className="gen-note">
                <span className="mono">{n.origin}</span> ({n.header || 'header'}): {n.note}
              </p>
            ))}
            <DestinationsEditor
              draft={effectivePolicy}
              setDraft={setPolicy}
              issues={shownPolicy}
              manual={{ enabled: manualEnabled }}
              disabled={busy}
            />
            {shownPolicy?.policy.map((t) => <Problem key={t} text={t} />)}
          </div>
        )}

        <button type="submit" className="btn btn-ink btn-block" disabled={busy}>
          {create.isPending ? 'Creating…' : 'Create agent'}
        </button>
        <button
          type="button"
          className="btn btn-block"
          disabled={busy}
          onClick={() => {
            setEditor(null)
            setTried(false)
            setRefineText('')
            setFeedError(null)
          }}
        >
          Start over
        </button>

        <details className="tool">
          <summary>Preview resources (JSON)</summary>
          <pre className="gen-preview">{buildPreviewJson({ ...editor, policy: effectivePolicy }, model)}</pre>
        </details>
      </form>
      {feedDialog}
    </>
  )
}

function NewServerCard({
  entry,
  index,
  problems,
  onChange,
  onRemove,
}: {
  entry: GeneratedServerEntry
  index: number
  problems?: Record<string, string>
  onChange: (update: (s: GeneratedServerEntry) => GeneratedServerEntry) => void
  onRemove: () => void
}) {
  const d = entry.draft
  const setDraft = (patch: Partial<typeof d>) => onChange((cur) => ({ ...cur, draft: { ...cur.draft, ...patch } }))
  const setHeader = (id: number, patch: Partial<HeaderDraft>) =>
    onChange((cur) => ({
      ...cur,
      draft: { ...cur.draft, headers: cur.draft.headers.map((h) => (h.id === id ? { ...h, ...patch } : h)) },
    }))
  const anySecret = d.headers.some((h) => h.secret)

  return (
    <div className="te-card" role="group" aria-label={`New MCP server ${d.name || index + 1}`}>
      <div className="te-card-head">
        <div className="field te-grow">
          <label htmlFor={`gsrv-${entry.id}-name`}>Name</label>
          <input
            id={`gsrv-${entry.id}-name`}
            className="input mono"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={63}
            placeholder="docs-mcp"
            value={d.name}
            onChange={(e) => setDraft({ name: e.target.value.toLowerCase() })}
          />
        </div>
        <button type="button" className="icon-btn te-remove" aria-label={`Remove MCP server ${d.name || index + 1}`} onClick={onRemove}>
          <Cross />
        </button>
      </div>
      <Problem text={problems?.name} />

      <div className="field">
        <label htmlFor={`gsrv-${entry.id}-desc`}>Description</label>
        <input
          id={`gsrv-${entry.id}-desc`}
          className="input"
          placeholder="What the server offers"
          value={d.description}
          onChange={(e) => setDraft({ description: e.target.value })}
        />
        <Problem text={problems?.description} />
      </div>
      <div className="field">
        <label htmlFor={`gsrv-${entry.id}-url`}>URL</label>
        <input
          id={`gsrv-${entry.id}-url`}
          className="input mono"
          type="url"
          inputMode="url"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="https://mcp.example.com/mcp"
          value={d.url}
          onChange={(e) => setDraft({ url: e.target.value })}
        />
        <Problem text={problems?.url} />
      </div>
      <div className="chips" role="group" aria-label="Protocol">
        <button
          type="button"
          className="chip te-chip"
          aria-pressed={d.protocol === 'STREAMABLE_HTTP'}
          onClick={() => setDraft({ protocol: 'STREAMABLE_HTTP' })}
        >
          Streamable HTTP
        </button>
        <button
          type="button"
          className="chip te-chip"
          aria-pressed={d.protocol === 'SSE'}
          onClick={() => setDraft({ protocol: 'SSE' })}
        >
          SSE
        </button>
      </div>

      <label className="check te-check">
        <input
          type="checkbox"
          role="switch"
          className="switch"
          checked={entry.attach}
          onChange={(e) => onChange((cur) => ({ ...cur, attach: e.target.checked }))}
        />
        <span>Attach to this agent</span>
      </label>
      {entry.attach && (
        <label className="check te-check">
          <input
            type="checkbox"
            role="switch"
            className="switch"
            checked={entry.requireApproval}
            onChange={(e) => onChange((cur) => ({ ...cur, requireApproval: e.target.checked }))}
          />
          <span>Require approval</span>
        </label>
      )}

      <div className="field">
        <span className="label">Headers</span>
        <button
          type="button"
          className="btn btn-sm te-btn"
          onClick={() => setDraft({ headers: [newHeaderDraft(), ...d.headers] })}
        >
          <Plus size={16} /> Add header
        </button>
        {d.headers.map((h) => (
          <div key={h.id} className="te-rule">
            <div className="te-header-row">
              <input
                className="input mono"
                aria-label="Header name"
                placeholder="Authorization"
                autoCapitalize="none"
                spellCheck={false}
                value={h.name}
                onChange={(e) => setHeader(h.id, { name: e.target.value })}
              />
              <button
                type="button"
                className="icon-btn te-remove"
                aria-label={`Remove header ${h.name || 'new'}`}
                onClick={() => setDraft({ headers: d.headers.filter((x) => x.id !== h.id) })}
              >
                <Cross />
              </button>
            </div>
            <input
              className="input mono"
              aria-label={`${h.name || 'Header'} value`}
              placeholder={h.secret ? 'Enter secret value' : 'Value'}
              autoCapitalize="none"
              spellCheck={false}
              type={h.secret ? 'password' : 'text'}
              autoComplete={h.secret ? 'new-password' : 'off'}
              value={h.value}
              onChange={(e) => setHeader(h.id, { value: e.target.value })}
            />
            <label className="check">
              <input
                type="checkbox"
                checked={h.secret}
                onChange={(e) => setHeader(h.id, { secret: e.target.checked })}
              />
              <span>Secret (stored in Kubernetes Secret)</span>
            </label>
            <Problem text={problems?.[`header-${h.id}`]} />
          </div>
        ))}
        <Problem text={problems?.headers} />
        {anySecret && d.name.trim() && (
          <p className="hint">
            Secret headers go in <span className="mono">{headerSecretName(d.name.trim())}</span>, deleted with the server.
          </p>
        )}
      </div>
    </div>
  )
}
