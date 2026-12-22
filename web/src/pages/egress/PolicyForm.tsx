// The destinations of an egress policy, one card each, with their credential rules. A multi-field form with
// one Save at the bottom; problems show once Save has been tried, next to the card they belong to.
import type { Dispatch, SetStateAction } from 'react'
import { useCredentialProviders } from '../../api'
import { Cross, Plus } from '../../components/Icons'
import type { EgressTLSPassthrough } from '../../kagentApi'
import {
  emptyDestination, emptyRule, isWildcard, LIMITS, manualKeys, manualSecretName,
  type DestinationDraft, type DraftIssues, type PolicyDraft, type RuleDraft,
} from './egress'

/** Typed-in credentials: whether the server can store them, and which keys already hold a value. */
export interface ManualSecrets {
  enabled: boolean
  /** Keys stored in <policy>-userui-manual; undefined while unknown (a new policy, or still loading). */
  stored?: string[]
  /** Why a typed value can't be saved here, when it isn't that the server has no Kubernetes API. */
  why?: string
}

export function DestinationsEditor({ draft, setDraft, issues, manual, disabled, passthrough = 0 }: {
  draft: PolicyDraft
  setDraft: Dispatch<SetStateAction<PolicyDraft>>
  /** Shown only once Save has been tried. */
  issues?: DraftIssues
  manual: ManualSecrets
  /** While a save is underway: what it wrote is laid over the form when it lands, so nothing may change meanwhile. */
  disabled?: boolean
  /** How many host:port pairs the policy passes through: they share the destinations' limit. */
  passthrough?: number
}) {
  const keys = manualKeys(draft)
  const secretName = manualSecretName(draft.name.trim() || '<policy>')
  const setDest = (id: number, f: (d: DestinationDraft) => DestinationDraft) =>
    setDraft((cur) => ({ ...cur, destinations: cur.destinations.map((d) => (d.id === id ? f(d) : d)) }))
  const full = draft.destinations.length + passthrough >= LIMITS.destinations
  return (
    <fieldset className="fields" disabled={disabled}>
    <div className="stack">
      <p className="eyebrow">Destinations</p>
      <button type="button" className="add-row te-add" disabled={full}
        onClick={() => setDraft((cur) => ({ ...cur, destinations: [emptyDestination(), ...cur.destinations] }))}>
        <span className="add-slot"><Plus /></span>Add destination
      </button>
      {draft.destinations.length === 0 && <p className="hint">No destinations yet.</p>}
      {draft.destinations.map((d, i) => (
        <DestinationCard key={d.id} dest={d} index={i} problems={issues?.destinations[d.id]} ruleIssues={issues?.rules}
          manual={manual} keys={keys} secretName={secretName} namespace={draft.namespace}
          onChange={(f) => setDest(d.id, f)}
          onRemove={() => setDraft((cur) => ({ ...cur, destinations: cur.destinations.filter((x) => x.id !== d.id) }))} />
      ))}
    </div>
    </fieldset>
  )
}

/** A policy's TLS passthrough entries, shown and not edited: a save keeps them as they are. */
export function PassthroughCard({ entries }: { entries: EgressTLSPassthrough[] }) {
  return (
    <div className="te-card" role="group" aria-label="TLS passthrough">
      <p className="eyebrow">TLS passthrough</p>
      {entries.map((t, i) => (
        <dl className="kv" key={i}>
          <dt>Hosts</dt><dd className="mono">{t.hostnames.map((h) => <div key={h}>{h}</div>)}</dd>
          <dt>{t.ports.numbers.length === 1 ? 'Port' : 'Ports'}</dt><dd className="mono">{t.ports.numbers.join(', ')}</dd>
        </dl>
      ))}
      <p className="hint">The gateway forwards TLS to these hosts without decrypting it: it adds no credential and sees no request. Saving keeps them; to change them, edit the policy with kubectl.</p>
    </div>
  )
}

function DestinationCard({ dest, index, problems, ruleIssues, manual, keys, secretName, namespace, onChange, onRemove }: {
  dest: DestinationDraft
  index: number
  problems?: string[]
  ruleIssues?: Record<number, string[]>
  manual: ManualSecrets
  keys: Map<number, string>
  secretName: string
  namespace: string
  onChange: (f: (d: DestinationDraft) => DestinationDraft) => void
  onRemove: () => void
}) {
  const wild = isWildcard(dest.origin)
  const setRule = (id: number, patch: Partial<RuleDraft>) =>
    onChange((d) => ({ ...d, rules: d.rules.map((r) => (r.id === id ? { ...r, ...patch } : r)) }))
  const oid = `origin-${dest.id}`
  return (
    <div className="te-card" role="group" aria-label={`Destination ${index + 1}`}>
      <div className="te-card-head">
        <div className="field te-grow">
          <label htmlFor={oid}>Origin</label>
          <input id={oid} className="input mono" inputMode="url" autoCapitalize="none" spellCheck={false} placeholder="https://api.example.com"
            value={dest.origin} onChange={(e) => onChange((d) => ({ ...d, origin: e.target.value }))} />
        </div>
        <button type="button" className="icon-btn te-remove" aria-label={`Remove destination ${dest.origin || index + 1}`} onClick={onRemove}><Cross /></button>
      </div>
      {problems?.map((p) => <p key={p} className="te-problem" role="alert">{p}</p>)}

      {wild ? (
        <p className="hint">A wildcard origin grants access only; it cannot carry credentials.</p>
      ) : (
        <>
          <button type="button" className="btn btn-sm te-btn" disabled={dest.rules.length >= LIMITS.rules}
            onClick={() => onChange((d) => ({ ...d, rules: [emptyRule(manual.enabled), ...d.rules] }))}><Plus size={16} /> Add credential rule</button>
          {dest.rules.length === 0 && <p className="hint">No credentials: requests go out as the agent sends them.</p>}
        </>
      )}
      {dest.rules.map((r) => (
        <RuleEditor key={r.id} rule={r} problems={ruleIssues?.[r.id]} onChange={(patch) => setRule(r.id, patch)}
          manual={manual} manualKey={keys.get(r.id)} secretName={secretName} namespace={namespace}
          onRemove={() => onChange((d) => ({ ...d, rules: d.rules.filter((x) => x.id !== r.id) }))} />
      ))}
    </div>
  )
}

function RuleEditor({ rule, problems, manual, manualKey, secretName, namespace, onChange, onRemove }: {
  rule: RuleDraft
  problems?: string[]
  manual: ManualSecrets
  manualKey?: string
  secretName: string
  namespace: string
  onChange: (patch: Partial<RuleDraft>) => void
  onRemove: () => void
}) {
  const id = (f: string) => `rule-${rule.id}-${f}`
  return (
    <div className="te-rule" role="group" aria-label={`Rule ${rule.header || 'new'}`}>
      <div className="te-pair">
        <div className="field">
          <label htmlFor={id('h')}>Header</label>
          <input id={id('h')} className="input mono" autoCapitalize="none" spellCheck={false} placeholder="Authorization"
            value={rule.header} onChange={(e) => onChange({ header: e.target.value })} />
        </div>
        <div className="field">
          <label htmlFor={id('p')}>Prefix</label>
          <input id={id('p')} className="input mono" autoCapitalize="none" spellCheck={false} placeholder="Bearer"
            value={rule.prefix} onChange={(e) => onChange({ prefix: e.target.value })} />
        </div>
      </div>
      {/* Shown only while it applies, so it also confirms a trailing space, which the box cannot show. */}
      {rule.prefix && !/\s$/.test(rule.prefix) && (
        <p className="hint">The prefix is joined to the value as typed. Add a space after it if the header needs one.</p>
      )}
      <div className="chips" role="group" aria-label="Credential">
        {(manual.enabled || rule.credential === 'manual') && (
          <button type="button" className="chip te-chip" aria-pressed={rule.credential === 'manual'} onClick={() => onChange({ credential: 'manual' })}>Enter value</button>
        )}
        <button type="button" className="chip te-chip" aria-pressed={rule.credential === 'secret'} onClick={() => onChange({ credential: 'secret' })}>Existing Secret</button>
        <button type="button" className="chip te-chip" aria-pressed={rule.credential === 'jwt'} onClick={() => onChange({ credential: 'jwt' })}>Actor JWT</button>
        <button type="button" className="chip te-chip" aria-pressed={rule.credential === 'provider'} onClick={() => onChange({ credential: 'provider' })}>Credential provider</button>
      </div>
      {rule.credential === 'manual' ? (
        <ManualValue rule={rule} manual={manual} manualKey={manualKey} secretName={secretName} onChange={onChange} id={id('v')} />
      ) : rule.credential === 'secret' ? (
        <div className="te-pair">
          <div className="field">
            <label htmlFor={id('sn')}>Secret</label>
            <input id={id('sn')} className="input mono" autoCapitalize="none" spellCheck={false} placeholder="name"
              value={rule.secretName} onChange={(e) => onChange({ secretName: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor={id('sk')}>Key</label>
            <input id={id('sk')} className="input mono" autoCapitalize="none" spellCheck={false} placeholder="token"
              value={rule.secretKey} onChange={(e) => onChange({ secretKey: e.target.value })} />
          </div>
        </div>
      ) : rule.credential === 'provider' ? (
        <>
          <ProviderName id={id('pn')} value={rule.providerName} onChange={(providerName) => onChange({ providerName })} />
          <div className="field">
            <label htmlFor={id('pp')}>Path</label>
            <input id={id('pp')} className="input mono" inputMode="url" autoCapitalize="none" spellCheck={false} placeholder="my-org/token"
              value={rule.providerPath} onChange={(e) => onChange({ providerPath: e.target.value })} />
          </div>
          <p className="hint">
            The egress gateway asks this provider, which must be registered with it, for{' '}
            <span className="mono te-wrap">{namespace}/{rule.providerPath.trim() || '<path>'}</span>.
          </p>
        </>
      ) : (
        <>
          <div className="field">
            <label htmlFor={id('aud')}>Audiences</label>
            <input id={id('aud')} className="input mono" autoCapitalize="none" spellCheck={false} placeholder="https://api.example.com, other"
              value={rule.audiences} onChange={(e) => onChange({ audiences: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor={id('exp')}>Lifetime (seconds, {LIMITS.minExp}–{LIMITS.maxExp})</label>
            <input id={id('exp')} className="input mono" inputMode="numeric" placeholder="900"
              value={rule.expiration} onChange={(e) => onChange({ expiration: e.target.value.replace(/[^0-9]/g, '') })} />
          </div>
        </>
      )}
      {problems?.map((p) => <p key={p} className="te-problem" role="alert">{p}</p>)}
      <div className="row-actions">
        <button type="button" className="btn btn-sm btn-danger te-btn" onClick={onRemove}>Remove rule</button>
      </div>
    </div>
  )
}

/** A dropdown of the names the server lists, or a text box when it lists none. A rule that already names another
 * provider keeps it, as an option of its own. */
function ProviderName({ id, value, onChange }: { id: string; value: string; onChange: (name: string) => void }) {
  const names = useCredentialProviders()
  return (
    <div className="field">
      <label htmlFor={id}>Provider name</label>
      {names.length > 0 ? (
        <select id={id} className="input mono" value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="">Choose a provider…</option>
          {value && !names.includes(value) && <option value={value}>{value} (not listed)</option>}
          {names.map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      ) : (
        <input id={id} className="input mono" inputMode="url" autoCapitalize="none" spellCheck={false} placeholder="vault.example.com"
          value={value} onChange={(e) => onChange(e.target.value)} />
      )}
    </div>
  )
}

/** A credential typed here. It is never shown again: the field says whether a value is stored, and typing
 * replaces it on Save. */
function ManualValue({ rule, manual, manualKey, secretName, onChange, id }: {
  rule: RuleDraft
  manual: ManualSecrets
  manualKey?: string
  secretName: string
  onChange: (patch: Partial<RuleDraft>) => void
  id: string
}) {
  const stored = !!rule.storedKey && manual.stored?.includes(rule.storedKey)
  const missing = !!rule.storedKey && manual.stored !== undefined && !stored
  return (
    <div className="field">
      <label htmlFor={id}>Value{stored ? ' · stored' : ''}</label>
      <input id={id} className="input mono" type="password" autoComplete="new-password" autoCapitalize="none" spellCheck={false}
        placeholder={stored ? '•••••••• (type to replace)' : 'Paste the credential'}
        value={rule.value} onChange={(e) => onChange({ value: e.target.value })} />
      {missing && !rule.value && <p className="te-problem" role="alert">No value is stored for this rule. Enter it and save.</p>}
      {!manual.enabled && <p className="te-problem" role="alert">{manual.why ?? "This server can't write Secrets, so a typed value can't be saved here."}</p>}
      {manual.enabled && (
        <p className="hint">
          Saved to the Secret <span className="mono">{secretName}</span>, key <span className="mono">{manualKey ?? '…'}</span>,
          when you save. The policy owns it, so deleting the policy deletes it.
        </p>
      )}
    </div>
  )
}
