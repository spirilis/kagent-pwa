// A new agent: its name, then what it is (an agent template, or the same fields set up here), what runs it, and
// which egress policies it uses, one of which can be made along with it.
import { useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import { errorText, useAppNamespace, useInfo } from '../../api'
import { TopBar, useShell } from '../../components/Layout'
import { useWrite } from '../../hooks'
import type { AgentSpec } from '../../kagentApi'
import { DestinationsEditor } from '../egress/PolicyForm'
import { draftIssues, emptyDestination, usePolicies, type PolicyDraft } from '../egress/egress'
import { Problem } from '../tools/ServerNewPage'
import { useTemplates } from '../tools/tools'
import { TemplateFields } from './TemplateFields'
import { MAX, createAgent, emptyTemplate, firstModel, nameProblem, templateProblems, templateSpec, useHarnesses, useModelConfigs } from './create'

/** The Template dropdown's "None" (no template can have this name). */
const INLINE = ':inline'

export function AgentNewPage() {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const { toast } = useShell()
  const ns = useAppNamespace()
  const allTemplates = useTemplates()
  const templates = allTemplates.data?.filter((t) => t.metadata.namespace === ns).map((t) => t.metadata.name)
  const harnesses = useHarnesses()
  const models = useModelConfigs()
  const policies = (usePolicies().data ?? []).filter((p) => p.metadata.namespace === ns).map((p) => p.metadata.name)
  const manualEnabled = !!useInfo().data?.manualSecrets

  const [name, setName] = useState('')
  const [picked, setPicked] = useState(params.get('template') ?? '')
  const [own, setOwn] = useState(emptyTemplate)
  const [pickedHarness, setHarness] = useState('')
  const [uses, setUses] = useState<string[]>([])
  const [withNew, setWithNew] = useState(false)
  const [policy, setPolicy] = useState<PolicyDraft>(() => ({ name: '', namespace: ns, destinations: [emptyDestination()] }))
  const [tried, setTried] = useState(false)

  // Not (yet) in the list: shown as nothing chosen.
  const template = picked === INLINE || templates?.includes(picked) ? picked : templates?.length === 0 ? INLINE : ''
  const inline = template === INLINE
  const harness = pickedHarness || (harnesses.data?.length === 1 ? harnesses.data[0] : '')
  const model = own.model || firstModel(models.data)
  const newPolicy = { ...policy, namespace: ns }

  const problems: Record<string, string> = inline ? templateProblems(own, model) : {}
  const badName = nameProblem(name)
  if (badName) problems.name = badName
  if (!template) problems.template = 'Choose a template, or None.'
  if (!harness) problems.harness = 'Choose a harness.'
  if (uses.length + (withNew ? 1 : 0) > MAX.egressPolicies) problems.egress = `Use at most ${MAX.egressPolicies} egress policies.`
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

  return (
    <>
      <TopBar back="/chats" backLabel="Chats" />
      <section className="hero"><h1 className="title">New agent</h1><p className="lede">in {ns}</p></section>
      <form className="section stack" noValidate onSubmit={(e) => {
        e.preventDefault()
        setTried(true)
        if (count) return toast(`Fix ${count} problem${count === 1 ? '' : 's'} first`)
        create.mutate(undefined, {
          onSuccess: (r) => {
            toast(r.egressPolicy ? `Agent created, with egress policy ${r.egressPolicy}` : 'Agent created')
            navigate(`/chats/${r.namespace}/${r.name}`, { replace: true })
          },
          onError: (err) => toast(errorText(err)),
        })
      }}>
        <div className="field">
          <label htmlFor="agent-name">Name</label>
          <input id="agent-name" className="input mono" autoCapitalize="none" spellCheck={false} maxLength={63} placeholder="researcher"
            value={name} onChange={(e) => setName(e.target.value.toLowerCase())} />
          <Problem text={shown.name} />
        </div>
        <div className="field">
          <label htmlFor="agent-template">Template</label>
          <select id="agent-template" className="input" value={template} onChange={(e) => setPicked(e.target.value)}>
            <option value="" disabled>{templates ? 'Choose a template…' : 'Loading…'}</option>
            {templates?.map((t) => <option key={t} value={t}>{t}</option>)}
            <option value={INLINE}>None: set it up here</option>
          </select>
          {allTemplates.error && <p className="error">{errorText(allTemplates.error)}</p>}
          <Problem text={shown.template} />
        </div>
        {inline && <TemplateFields namespace={ns} draft={own} setDraft={setOwn} problems={shown} />}
        <div className="field">
          <label htmlFor="agent-harness">Harness</label>
          <select id="agent-harness" className="input" value={harness} onChange={(e) => setHarness(e.target.value)}>
            {!harness && <option value="">{harnesses.isPending ? 'Loading…' : harnesses.data?.length ? 'Choose a harness…' : 'No harnesses'}</option>}
            {harnesses.data?.map((h) => <option key={h} value={h}>{h}</option>)}
          </select>
          <p className="hint">What runs the agent. It can't be changed later.</p>
          {harnesses.error && <p className="error">{errorText(harnesses.error)}</p>}
          <Problem text={shown.harness} />
        </div>
        <div className="field">
          <span className="label" id="agent-egress">Egress policies</span>
          <div className="chips" role="group" aria-labelledby="agent-egress">
            {policies.map((n) => {
              const on = uses.includes(n)
              return <button key={n} type="button" className="chip te-chip chip-wrap" aria-pressed={on} onClick={() => setUses(on ? uses.filter((x) => x !== n) : [...uses, n])}>{n}</button>
            })}
            <button type="button" className="chip te-chip" aria-pressed={withNew} onClick={() => setWithNew(!withNew)}>+ New policy</button>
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
        <button type="submit" className="btn btn-ink btn-block" disabled={create.isPending}>Create agent</button>
      </form>
    </>
  )
}
