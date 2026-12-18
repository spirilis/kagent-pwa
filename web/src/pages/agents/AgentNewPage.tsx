// A new agent, or an existing one edited: its name, then what it is (an agent template, or the same fields set up
// here), what runs it, and which egress policies it uses, one of which can be made along with a new agent. Editing
// keeps the name and harness (kagent can't change them) and lays the form over the agent kagent holds, so what the
// form doesn't show is kept.
import { useState } from 'react'
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { errorText, useAppNamespace, useInfo } from '../../api'
import { TopBar, useShell } from '../../components/Layout'
import { useWrite } from '../../hooks'
import type { AgentCR, AgentSpec, AgentTemplateSpec } from '../../kagentApi'
import { DestinationsEditor } from '../egress/PolicyForm'
import { draftIssues, emptyDestination, isEgressPolicyRef, usePolicies, type PolicyDraft } from '../egress/egress'
import { Problem } from '../tools/ServerNewPage'
import { updateAgentWith, useAgent, useTemplates } from '../tools/tools'
import { TemplateFields } from './TemplateFields'
import {
  MAX, changedMeanwhile, createAgent, draftFromSpec, emptyTemplate, firstModel, nameProblem, overlayAgentSpec,
  templateProblems, templateSpec, useHarnesses, useModelConfigs, type TemplateDraft,
} from './create'

/** The Template dropdown's "None" (no template can have this name). */
const INLINE = ':inline'

export function AgentNewPage() {
  return <AgentForm />
}

export function AgentEditPage() {
  const { ns = '', agent = '' } = useParams()
  // The form keeps what it first loaded and a save checks that it is still current, so it starts from a copy
  // read now: one cached before a change made on another page (an egress switch, a tool binding) could only be
  // refused. Once shown the form stays, whatever is read later.
  const a = useAgent(ns, agent, true)
  if (!a.data || !a.isFetchedAfterMount) return <Loading back={`/chats/${ns}/${agent}`} title={`Edit ${agent}`} error={a.error} />
  return <AgentForm existing={a.data} />
}

/** An edit page waiting for the object it edits. */
export function Loading({ back, title, error }: { back: string; title: string; error: unknown }) {
  return (
    <>
      <TopBar back={back} backLabel="Back" />
      <section className="hero"><h1 className="title">{title}</h1></section>
      <section className="section">{error ? <p className="error">{errorText(error)}</p> : <p className="hint">Loading…</p>}</section>
    </>
  )
}

/** Back where the user came from, or to `fallback` when the page was opened directly. */
export function useGoBack(fallback: string) {
  const navigate = useNavigate()
  const location = useLocation()
  return () => (location.key !== 'default' ? navigate(-1) : navigate(fallback, { replace: true }))
}

function AgentForm({ existing }: { existing?: AgentCR }) {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const { toast } = useShell()
  const appNs = useAppNamespace()
  const ns = existing?.metadata.namespace ?? appNs
  const allTemplates = useTemplates()
  const nsTemplates = allTemplates.data?.filter((t) => t.metadata.namespace === ns)
  const templates = nsTemplates?.map((t) => t.metadata.name)
  const harnesses = useHarnesses()
  const models = useModelConfigs()
  const policies = (usePolicies().data ?? []).filter((p) => p.metadata.namespace === ns).map((p) => p.metadata.name)
  const manualEnabled = !!useInfo().data?.manualSecrets

  // Editing: the agent as loaded. Its inline spec (or, once None is chosen, a copy of its template's) is the base
  // the form's own fields are laid over.
  const [loaded] = useState(() => existing && {
    generation: existing.metadata.generation,
    inline: existing.spec.template.inline,
    draft: existing.spec.template.inline ? draftFromSpec(existing.spec.template.inline) : undefined,
  })
  const [base, setBase] = useState<{ spec: AgentTemplateSpec; draft: TemplateDraft } | undefined>(
    () => loaded?.inline && loaded.draft ? { spec: loaded.inline, draft: loaded.draft } : undefined)

  const [name, setName] = useState(existing?.metadata.name ?? '')
  const [picked, setPicked] = useState(existing ? existing.spec.template.ref?.name ?? INLINE : params.get('template') ?? '')
  const [own, setOwn] = useState<TemplateDraft>(() => loaded?.draft ?? emptyTemplate())
  const [pickedHarness, setHarness] = useState('')
  // The picker manages EgressPolicy references only. One to another kind is saved unchanged, and its name
  // cannot be picked as a policy too (kagent keeps names unique across kinds).
  const [uses, setUses] = useState<string[]>(() => (existing?.spec.egressPolicyRefs ?? []).filter(isEgressPolicyRef).map((r) => r.name))
  const otherRefs = (existing?.spec.egressPolicyRefs ?? []).filter((r) => !isEgressPolicyRef(r)).map((r) => r.name)
  const [withNew, setWithNew] = useState(false)
  const [policy, setPolicy] = useState<PolicyDraft>(() => ({ name: '', namespace: ns, destinations: [emptyDestination()] }))
  const [tried, setTried] = useState(false)

  // Not (yet) in the list: shown as nothing chosen. An agent being edited keeps its template while the list loads.
  const template = picked === INLINE || templates?.includes(picked) || (existing && !templates) ? picked : templates?.length === 0 ? INLINE : ''
  const inline = template === INLINE
  const harness = existing ? existing.spec.harnessRef?.name ?? '' : pickedHarness || (harnesses.data?.length === 1 ? harnesses.data[0] : '')
  const model = own.model || firstModel(models.data)
  const newPolicy = { ...policy, namespace: ns }

  const choose = (value: string) => {
    // Editing an agent that used a template: None starts from a copy of that template, to change from there.
    if (existing && value === INLINE && !base) {
      if (!nsTemplates) return // the templates are still loading (the option is disabled until then)
      const from = nsTemplates.find((t) => t.metadata.name === (template === INLINE ? '' : template))?.spec
      if (from) {
        const draft = draftFromSpec(from)
        setBase({ spec: from, draft })
        setOwn(draft)
      } else setBase({ spec: {}, draft: own })
    }
    setPicked(value)
  }

  const problems: Record<string, string> = inline ? templateProblems(own, model) : {}
  const badName = existing ? undefined : nameProblem(name)
  if (badName) problems.name = badName
  if (!template) problems.template = 'Choose a template, or None.'
  if (!harness) problems.harness = 'Choose a harness.'
  if (uses.length + otherRefs.length + (withNew ? 1 : 0) > MAX.egressPolicies) problems.egress = `Use at most ${MAX.egressPolicies} egress policies.`
  const shown = tried ? problems : {}
  const issues = withNew ? draftIssues(newPolicy, true, true) : undefined
  const count = Object.keys(problems).length + (issues?.count ?? 0)

  const create = useWrite(() => {
    const spec: AgentSpec = {
      template: inline ? { inline: templateSpec(own, model) } : { ref: { name: template } },
      harnessRef: { name: harness },
      ...(uses.length ? { egressPolicyRefs: uses.map((n) => ({ name: n })) } : {}),
    }
    return createAgent(name.trim(), spec, withNew ? newPolicy : undefined)
  })
  const save = useWrite(() => updateAgentWith(ns, name, (cur) => {
    if (cur.metadata.generation !== loaded?.generation) throw changedMeanwhile('agent')
    const choice = inline
      ? { inline: { base: base?.spec ?? {}, loaded: base?.draft ?? emptyTemplate(), draft: own, model } }
      : { ref: template }
    return { ...cur, spec: overlayAgentSpec(cur.spec, choice, uses) }
  }))
  const back = `/chats/${ns}/${name}`
  const goBack = useGoBack(back)
  const busy = create.isPending || save.isPending

  return (
    <>
      <TopBar back={existing ? back : '/chats'} backLabel={existing ? name : 'Chats'} />
      <section className="hero">
        <h1 className="title">{existing ? `Edit ${name}` : 'New agent'}</h1>
        <p className="lede">{existing ? `Agent in ${ns}` : `in ${ns}`}</p>
      </section>
      <form className="section stack" noValidate onSubmit={(e) => {
        e.preventDefault()
        setTried(true)
        if (count) return toast(`Fix ${count} problem${count === 1 ? '' : 's'} first`)
        if (existing) {
          return save.mutate(undefined, {
            onSuccess: () => {
              toast('Agent saved')
              goBack()
            },
            onError: (err) => toast(errorText(err)),
          })
        }
        create.mutate(undefined, {
          onSuccess: (r) => {
            toast(r.egressPolicy ? `Agent created, with egress policy ${r.egressPolicy}` : 'Agent created')
            navigate(`/chats/${r.namespace}/${r.name}`, { replace: true })
          },
          onError: (err) => toast(errorText(err)),
        })
      }}>
        {!existing && (
          <div className="field">
            <label htmlFor="agent-name">Name</label>
            <input id="agent-name" className="input mono" autoCapitalize="none" spellCheck={false} maxLength={63} placeholder="researcher"
              value={name} onChange={(e) => setName(e.target.value.toLowerCase())} />
            <Problem text={shown.name} />
          </div>
        )}
        <div className="field">
          <label htmlFor="agent-template">Template</label>
          <select id="agent-template" className="input" value={template} onChange={(e) => choose(e.target.value)}>
            <option value="" disabled>{templates ? 'Choose a template…' : 'Loading…'}</option>
            {existing && !templates && template && template !== INLINE && <option value={template}>{template}</option>}
            {templates?.map((t) => <option key={t} value={t}>{t}</option>)}
            {/* Editing an agent that uses a template: None starts from a copy of that template, so it waits for
                the templates. Chosen before they came, it started from nothing and a save dropped the rest. */}
            <option value={INLINE} disabled={!!existing && !base && !nsTemplates}>None: set it up here</option>
          </select>
          {existing && inline && !loaded?.inline && <p className="hint">Starts as a copy of the template it used; the template itself is not changed.</p>}
          {allTemplates.error && <p className="error">{errorText(allTemplates.error)}</p>}
          <Problem text={shown.template} />
        </div>
        {inline && <TemplateFields namespace={ns} draft={own} setDraft={setOwn} problems={shown} />}
        <div className="field">
          <label htmlFor="agent-harness">Harness</label>
          {existing ? (
            <>
              <input id="agent-harness" className="input mono" value={harness} readOnly />
              <p className="hint">What runs the agent. kagent can't change it.</p>
            </>
          ) : (
            <>
              <select id="agent-harness" className="input" value={harness} onChange={(e) => setHarness(e.target.value)}>
                {!harness && <option value="">{harnesses.isPending ? 'Loading…' : harnesses.data?.length ? 'Choose a harness…' : 'No harnesses'}</option>}
                {harnesses.data?.map((h) => <option key={h} value={h}>{h}</option>)}
              </select>
              <p className="hint">What runs the agent. It can't be changed later.</p>
              {harnesses.error && <p className="error">{errorText(harnesses.error)}</p>}
            </>
          )}
          <Problem text={shown.harness} />
        </div>
        <div className="field">
          <span className="label" id="agent-egress">Egress policies</span>
          <div className="chips" role="group" aria-labelledby="agent-egress">
            {[...policies, ...uses.filter((n) => !policies.includes(n))].map((n) => {
              const on = uses.includes(n)
              return (
                <button key={n} type="button" className="chip te-chip chip-wrap" aria-pressed={on} disabled={otherRefs.includes(n)}
                  title={otherRefs.includes(n) ? 'This agent already uses another kind of reference with this name' : undefined}
                  onClick={() => setUses(on ? uses.filter((x) => x !== n) : [...uses, n])}>{n}</button>
              )
            })}
            {!existing && <button type="button" className="chip te-chip" aria-pressed={withNew} onClick={() => setWithNew(!withNew)}>+ New policy</button>}
          </div>
          <Problem text={shown.egress} />
        </div>
        {withNew && (
          <div className="stack" role="group" aria-label="New egress policy">
            <div className="field">
              <label htmlFor="agent-policy">New policy's name (optional)</label>
              <input id="agent-policy" className="input mono" autoCapitalize="none" spellCheck={false} maxLength={63} placeholder={name || 'the agent’s name'}
                value={policy.name} onChange={(e) => setPolicy((cur) => ({ ...cur, name: e.target.value.toLowerCase() }))} />
              <p className="hint">Left blank, it is named after the agent, with -1, -2… added if that is taken.</p>
            </div>
            <DestinationsEditor draft={newPolicy} setDraft={setPolicy} issues={tried ? issues : undefined} manual={{ enabled: manualEnabled }} />
            {tried && issues?.policy.map((t) => <Problem key={t} text={t} />)}
          </div>
        )}
        <button type="submit" className="btn btn-ink btn-block" disabled={busy}>{existing ? 'Save changes' : 'Create agent'}</button>
      </form>
    </>
  )
}
