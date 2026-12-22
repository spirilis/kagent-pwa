// Egress: the policy list (new first), a new policy, and one policy: its destinations (Save at the bottom),
// the agents that use it (a switch each, saved on change), Delete, then the facts. A policy swipes left/right to
// the next/previous one in the list, except while its form holds unsaved changes.
import { useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { errorText, useAppNamespace, useInfo } from '../../api'
import { Chevron, Plus, StatusDot } from '../../components/Icons'
import { TopBar, useShell } from '../../components/Layout'
import { Pager, PagerPos, neighbours, type Neighbours } from '../../components/Pager'
import { useWrite } from '../../hooks'
import type { AgentCR, EgressPolicyCR } from '../../kagentApi'
import { useAgents } from '../chats/AgentsPage'
import { updateAgentWith } from '../tools/tools'
import { Problem } from '../tools/ServerNewPage'
import {
  afterSave, appliedState, deletePolicy, draftFromPolicy, draftIssues, emptyDestination, hasTypedValues, isEgressPolicyRef, passthroughGrants, refersTo,
  reloadedDraft, savePolicy, specKey, useEgressSecret, usePolicies, usePolicy,
  type PolicyDraft,
} from './egress'
import { DestinationsEditor, PassthroughCard } from './PolicyForm'

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** "2 destinations", "1 destination · 3 TLS passthrough", or "3 TLS passthrough" for a policy with nothing else. */
function grantsText(p: EgressPolicyCR): string {
  const dests = p.spec.destinations?.length ?? 0
  const passed = passthroughGrants(p).length
  return [dests || !passed ? plural(dests, 'destination') : '', passed ? `${passed} TLS passthrough` : ''].filter(Boolean).join(' · ')
}

export function EgressPage() {
  const ns = useAppNamespace()
  const all = usePolicies()
  const policies = { ...all, data: all.data?.filter((p) => p.metadata.namespace === ns) }
  const agents = useAgents()
  return (
    <>
      <TopBar />
      <section className="hero"><h1 className="title">Egress</h1></section>
      <section className="section">
        <ul className="list" aria-label="Egress policies">
          <li>
            <Link className="add-row" to="/egress/new"><span className="add-slot"><Plus /></span>New egress policy</Link>
          </li>
          {policies.data?.map((p) => {
            const used = (agents.data ?? []).filter((a) => refersTo(a, p.metadata)).length
            return (
              <li key={`${ns}/${p.metadata.name}`}>
                <Link className="row" to={`/egress/${ns}/${p.metadata.name}`}>
                  <div className="row-body">
                    <span className="row-name one-line">{p.metadata.name}</span>
                    <span className="row-desc one-line">{[...(p.spec.destinations ?? []).map((d) => d.origin.replace(/^https?:\/\//, '')), ...passthroughGrants(p)].join(', ')}</span>
                    <span className="row-meta one-line">{grantsText(p)} · used by {plural(used, 'agent')}</span>
                  </div>
                  <Chevron />
                </Link>
              </li>
            )
          })}
        </ul>
        {policies.error && <p className="error">{errorText(policies.error)}</p>}
        {policies.data?.length === 0 && <p className="hint">No egress policies yet. Agents reach only what their runtime allows by default.</p>}
      </section>
    </>
  )
}

export function PolicyNewPage() {
  const navigate = useNavigate()
  const { toast } = useShell()
  const ns = useAppNamespace()
  const manualEnabled = !!useInfo().data?.manualSecrets
  const [draft, setDraft] = useState<PolicyDraft>(() => ({ name: '', namespace: ns, destinations: [emptyDestination()] }))
  const [tried, setTried] = useState(false)
  const issues = draftIssues({ ...draft, namespace: ns }, true)
  const save = useWrite(() => savePolicy({ ...draft, namespace: ns }, ns))
  return (
    <>
      <TopBar back="/egress" backLabel="Egress" />
      <section className="hero"><h1 className="title">New egress policy</h1><p className="lede">in {ns}</p></section>
      <form className="section stack" noValidate onSubmit={(e) => {
        e.preventDefault()
        setTried(true)
        if (issues.count) return toast(`Fix ${plural(issues.count, 'problem')} first`)
        save.mutate(undefined, {
          onSuccess: (ref) => {
            toast(ref.secretError ? `Policy created, but its typed-in values were not saved: ${errorText(ref.secretError)}` : 'Egress policy created')
            navigate(`/egress/${ref.namespace}/${ref.name}`, { replace: true })
          },
          onError: (err) => toast(errorText(err)),
        })
      }}>
        <div className="field">
          <label htmlFor="pol-name">Name</label>
          <input id="pol-name" className="input mono" autoCapitalize="none" spellCheck={false} placeholder="github-api"
            value={draft.name} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value.toLowerCase() }))} />
        </div>
        <DestinationsEditor draft={{ ...draft, namespace: ns }} setDraft={setDraft} issues={tried ? issues : undefined} manual={{ enabled: manualEnabled }} />
        {tried && issues.policy.map((p) => <Problem key={p} text={p} />)}
        <button type="submit" className="btn btn-ink btn-block" disabled={save.isPending}>Create policy</button>
      </form>
    </>
  )
}

export function PolicyPage() {
  const { ns = '', name = '' } = useParams()
  const policy = usePolicy(ns, name)
  const appNs = useAppNamespace()
  const sib = neighbours((usePolicies().data ?? []).filter((p) => p.metadata.namespace === appNs).map((p) => p.metadata.name), name)
  return (
    <>
      <TopBar back="/egress" backLabel="Egress"><PagerPos sib={sib} what="Policy" /></TopBar>
      {policy.error && (
        <>
          <section className="hero"><h1 className="title">{name}</h1></section>
          <section className="section"><p className="error">{errorText(policy.error)}</p></section>
        </>
      )}
      {policy.data && <PolicyDetail key={`${ns}/${name}`} policy={policy.data} sib={sib} />}
    </>
  )
}

function PolicyDetail({ policy, sib }: { policy: EgressPolicyCR; sib: Neighbours }) {
  const navigate = useNavigate()
  const { toast } = useShell()
  const ns = policy.metadata.namespace ?? ''
  const name = policy.metadata.name
  const agents = useAgents()
  const inNs = (agents.data ?? []).filter((a) => a.metadata.namespace === ns)
  const users = inNs.filter((a) => refersTo(a, policy.metadata))

  // `base` is the copy the form was last loaded from. A newer copy from the server replaces the form only
  // while nothing in it is unsaved; after a save, the new copy matches the form, so it is clean again.
  const [base, setBase] = useState(() => draftFromPolicy(policy))
  const [draft, setDraft] = useState(base)
  const [tried, setTried] = useState(false)
  const dirty = specKey(draft) !== specKey(base) || hasTypedValues(draft)
  // Typed-in values live in the app's namespace only: a policy of another one (opened by its link) neither
  // reads nor writes the Secret of this namespace's policy of the same name.
  const appNs = useAppNamespace()
  const local = ns === appNs
  const manualEnabled = !!useInfo().data?.manualSecrets && local
  const secret = useEgressSecret(name, ns, manualEnabled)
  useEffect(() => {
    const next = draftFromPolicy(policy)
    setDraft((cur) => reloadedDraft(cur, base, next))
    setBase(next)
    // Only a new resourceVersion means a new copy; `base` is read as it was before it.
  }, [policy.metadata.resourceVersion])
  const passthrough = passthroughGrants(policy).length
  const issues = draftIssues(draft, false, false, passthrough)
  const save = useWrite(() => savePolicy(draft, appNs, policy))
  const del = useWrite(() => deletePolicy(ns, name))
  const deprecated = (policy.spec.destinations ?? []).some((d) => d.authentication)

  return (
    <Pager sib={sib} to={(to) => `/egress/${ns}/${to}`} disabled={dirty} ignore="button, input, textarea, select, label">
      <section className="hero">
        <h1 className="title">{name}</h1>
        <p className="lede">{ns} · {grantsText(policy)} · used by {plural(users.length, 'agent')}</p>
      </section>

      <form className="section stack" noValidate onSubmit={(e) => {
        e.preventDefault()
        setTried(true)
        if (issues.count) return toast(`Fix ${plural(issues.count, 'problem')} first`)
        save.mutate(undefined, {
          onSuccess: (ref) => {
            setTried(false)
            setDraft(afterSave)
            toast(ref.secretError ? `Policy saved, but the values it no longer uses are still in its Secret: ${errorText(ref.secretError)}` : 'Egress policy saved')
          },
          onError: (err) => toast(errorText(err)),
        })
      }}>
        {deprecated && <p className="hint">This policy uses the older single-credential form; saving writes it as rules.</p>}
        <DestinationsEditor draft={draft} setDraft={setDraft} issues={tried ? issues : undefined} disabled={save.isPending} passthrough={passthrough}
          manual={{ enabled: manualEnabled, stored: secret.data?.keys, why: local ? undefined : `Typed-in values are kept only for policies in ${appNs}.` }} />
        {passthrough > 0 && <PassthroughCard entries={policy.spec.tlsPassthrough!} />}
        {secret.error && <p className="hint">Typed-in values: {errorText(secret.error)}</p>}
        {tried && issues.policy.map((p) => <Problem key={p} text={p} />)}
        <div className="row-actions">
          <button type="submit" className="btn btn-ink te-btn" disabled={!dirty || save.isPending}>Save policy</button>
          {dirty && <button type="button" className="btn te-btn" disabled={save.isPending} onClick={() => { setDraft(base); setTried(false) }}>Undo changes</button>}
        </div>
      </form>

      <section className="section">
        <p className="eyebrow">Used by agents</p>
        {agents.error && <p className="error">{errorText(agents.error)}</p>}
        {agents.data && inNs.length === 0 && <p className="hint">No agents in {ns}.</p>}
        {inNs.length > 0 && (
          <ul className="list" aria-label="Agents">
            {inNs.map((a) => <AgentPolicySwitch key={a.metadata.name} agent={a} policy={policy} />)}
          </ul>
        )}
      </section>

      <section className="section">
        <div className="row-actions">
          <button type="button" className="btn btn-danger" disabled={del.isPending} onClick={() => {
            const warn = users.length ? ` ${plural(users.length, 'agent')} still use${users.length === 1 ? 's' : ''} it.` : ''
            if (!window.confirm(`Delete the egress policy “${name}”?${warn}`)) return
            del.mutate(undefined, {
              onSuccess: () => {
                toast('Egress policy deleted')
                navigate('/egress', { replace: true })
              },
              onError: (e) => toast(errorText(e)),
            })
          }}>Delete policy</button>
        </div>
      </section>

      <section className="section facts">
        <dl className="kv">
          <dt>ref</dt><dd className="mono">{ns}/{name}</dd>
          {policy.metadata.creationTimestamp && <><dt>created</dt><dd>{new Date(policy.metadata.creationTimestamp).toLocaleString()}</dd></>}
          {policy.metadata.resourceVersion && <><dt>version</dt><dd className="mono">{policy.metadata.resourceVersion}</dd></>}
        </dl>
      </section>
    </Pager>
  )
}

/** Whether an agent selects this policy; saved the moment it changes, held until the server agrees. */
function AgentPolicySwitch({ agent, policy }: { agent: AgentCR; policy: EgressPolicyCR }) {
  const { toast } = useShell()
  const ns = agent.metadata.namespace ?? ''
  const name = agent.metadata.name
  const on = refersTo(agent, policy.metadata)
  // A reference to another kind may hold this policy's name; names are unique across kinds, so the agent
  // cannot select the policy as well, and that reference is not this switch's to remove.
  const other = (agent.spec.egressPolicyRefs ?? []).find((r) => r.name === policy.metadata.name && !isEgressPolicyRef(r))
  const [want, setWant] = useState<boolean | null>(null)
  const checked = want ?? on
  useEffect(() => {
    if (want === on) setWant(null)
  }, [want, on])
  const save = useWrite((use: boolean) => updateAgentWith(ns, name, (cur) => {
    const refs = (cur.spec.egressPolicyRefs ?? []).filter((r) => r.name !== policy.metadata.name || !isEgressPolicyRef(r))
    const next = use ? [...refs, { name: policy.metadata.name }] : refs
    const spec = { ...cur.spec, egressPolicyRefs: next.length ? next : undefined }
    return { ...cur, spec }
  }))
  const state = on ? appliedState(agent, policy.metadata) : null
  return (
    <li className="row">
      {state ? <StatusDot tone={state.tone} label={state.label} /> : <span className="te-dot-slot" aria-hidden="true" />}
      <Link className="row-body" to={`/chats/${ns}/${name}`}>
        <span className="row-name one-line">{name}</span>
        <span className="row-meta one-line">{state ? state.label : other ? `uses the ${other.kind ?? 'reference'} named ${other.name} instead` : 'not using this policy'}</span>
      </Link>
      <label className="switch-wrap">
        <input type="checkbox" role="switch" className="switch" checked={checked} disabled={!!other}
          aria-label={`${name}: ${checked ? 'uses' : 'does not use'} ${policy.metadata.name}`}
          onChange={(e) => {
            const v = e.target.checked
            setWant(v)
            save.mutate(v, {
              onSuccess: () => toast(v ? `${name} uses ${policy.metadata.name}` : `${name} no longer uses ${policy.metadata.name}`),
              onError: (err) => {
                setWant(null)
                toast(errorText(err))
              },
            })
          }} />
      </label>
    </li>
  )
}
