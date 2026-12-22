// Egress policies: queries, the editable draft, kagent's own validation rules (mirrored from
// ui/src/api/domain/egressPolicies.ts so the form and the CRD agree), and the writes.
import { useQuery } from '@tanstack/react-query'
import { api } from '../../api'
import { EgressPolicyService } from '../../gen/kagent/api/v1/egress_policies_pb'
import { API_VERSION, condition, unwrap, wrap, type AgentCR, type EgressDestination, type EgressPolicyCR, type EgressPolicyRef, type EgressRule } from '../../kagentApi'
import { rpc } from '../../rpc'
import { KAGENT_GROUP, labelProblem, subdomainProblem } from '../tools/tools'

const svc = () => rpc(EgressPolicyService)

export function usePolicies() {
  return useQuery({
    queryKey: ['egressPolicies'],
    queryFn: async () =>
      (await svc().listEgressPolicies({})).egressPolicies.map((p) => unwrap<EgressPolicyCR>(p.resource)).filter((p): p is EgressPolicyCR => !!p),
  })
}

export function usePolicy(namespace: string, name: string) {
  return useQuery({
    queryKey: ['egressPolicy', namespace, name],
    queryFn: async () => {
      const p = unwrap<EgressPolicyCR>((await svc().getEgressPolicy({ ref: { namespace, name } })).egressPolicy?.resource)
      if (!p) throw new Error(`Egress policy ${namespace}/${name} came back empty`)
      return p
    },
  })
}

/** Whether an agent's reference selects an EgressPolicy: an omitted group and kind mean one (as kagent reads
 * them). A reference to another kind may carry a policy's name without selecting it. */
export const isEgressPolicyRef = (r: EgressPolicyRef) =>
  (r.group ?? KAGENT_GROUP) === KAGENT_GROUP && (r.kind ?? 'EgressPolicy') === 'EgressPolicy'

export const refersTo = (a: AgentCR, p: { namespace?: string; name: string }) =>
  a.metadata.namespace === p.namespace && (a.spec.egressPolicyRefs ?? []).some((r) => r.name === p.name && isEgressPolicyRef(r))

// ---------- draft ----------

/**
 * secret: a Secret that already exists; manual: a value typed here, kept in <policy>-userui-manual; jwt: an Actor
 * JWT; provider: an external credential provider registered with the egress gateway.
 */
export type Credential = 'secret' | 'manual' | 'jwt' | 'provider'

/** The Secret kagent-pwa keeps typed-in credentials in, one per policy (server: internal/manualsecret). */
export const manualSecretName = (policy: string) => `${policy}-userui-manual`

export interface RuleDraft {
  id: number
  header: string
  prefix: string
  credential: Credential
  secretName: string
  secretKey: string
  /** manual: the value typed now (never loaded back; empty keeps the stored one). */
  value: string
  /** manual: the key it was stored under when the policy was loaded, if any. */
  storedKey: string
  /** Comma or space separated. */
  audiences: string
  /** Seconds as typed; empty means the CRD default (900). */
  expiration: string
  providerName: string
  providerPath: string
}

export interface DestinationDraft {
  id: number
  origin: string
  rules: RuleDraft[]
}

export interface PolicyDraft {
  name: string
  namespace: string
  destinations: DestinationDraft[]
}

let nextId = 1

export const emptyRule = (manual = false): RuleDraft => ({
  id: nextId++, header: '', prefix: '', credential: manual ? 'manual' : 'secret',
  secretName: '', secretKey: '', value: '', storedKey: '', audiences: '', expiration: '', providerName: '', providerPath: '',
})
export const emptyDestination = (): DestinationDraft => ({ id: nextId++, origin: 'https://', rules: [] })

const ruleDraft = (r: EgressRule, policy: string): RuleDraft => {
  const manual = !!r.secretKeyRef && r.secretKeyRef.name === manualSecretName(policy)
  return {
    id: nextId++,
    header: r.header,
    prefix: r.prefix ?? '',
    credential: r.credentialProvider ? 'provider' : r.actorJwt ? 'jwt' : manual ? 'manual' : 'secret',
    secretName: manual ? '' : r.secretKeyRef?.name ?? '',
    secretKey: manual ? '' : r.secretKeyRef?.key ?? '',
    value: '',
    storedKey: manual ? r.secretKeyRef!.key : '',
    audiences: (r.actorJwt?.audiences ?? []).join(', '),
    expiration: r.actorJwt?.expirationSeconds?.toString() ?? '',
    providerName: r.credentialProvider?.name ?? '',
    providerPath: r.credentialProvider?.path ?? '',
  }
}

/** The rules a destination sets: its rules, or the deprecated single authentication as the first rule. */
export const destinationRules = (d: EgressDestination): EgressRule[] => d.rules ?? (d.authentication ? [d.authentication] : [])

/** The host:port pairs a policy passes through without decrypting. Each counts as a destination toward kagent's limit. */
export const passthroughGrants = (p: EgressPolicyCR): string[] =>
  (p.spec.tlsPassthrough ?? []).flatMap((t) => t.hostnames.flatMap((h) => t.ports.numbers.map((n) => `${h}:${n}`)))

export function draftFromPolicy(p: EgressPolicyCR): PolicyDraft {
  return {
    name: p.metadata.name,
    namespace: p.metadata.namespace ?? '',
    destinations: (p.spec.destinations ?? []).map((d) => ({ id: nextId++, origin: d.origin, rules: destinationRules(d).map((r) => ruleDraft(r, p.metadata.name)) })),
  }
}

const splitAudiences = (s: string) => s.split(/[\s,]+/).filter(Boolean)

/**
 * The readable Secret key for a typed-in credential: one per rule, <origin>.<header> made Secret-key-safe.
 * Destinations are keyed by origin, and headers are unique (ignoring case) within a destination's rules, so
 * the scheme and port are part of it: https://api.github.com → api.github.com.authorization,
 * https://h:8443 → h_8443.authorization, http://h → http_h.authorization (hostnames never contain "_").
 */
export function manualKey(origin: string, header: string): string {
  let base = origin.trim()
  try {
    const u = new URL(base)
    base = (u.protocol === 'http:' ? 'http_' : '') + u.host.replace(':', '_')
  } catch {
    /* validation reports the origin */
  }
  return `${base}.${header.trim().toLowerCase()}`.replace(/[^-._a-zA-Z0-9]/g, '-')
}

const MAX_KEY = 253 // a Secret key's limit
const fitKey = (base: string, n: number) => {
  const suffix = n > 1 ? `-${n}` : ''
  return base.slice(0, MAX_KEY - suffix.length) + suffix
}

/**
 * Each typed-in rule's key (by rule id), across every rule of every destination. A rule keeps the key its value
 * is stored under until a new value is typed (so editing its origin or header does not orphan the value), and
 * those keys are claimed first: a newly typed value never takes, and overwrites, a key another rule still
 * reads. Rules that share a stored key keep sharing it. New keys are unique, with -2, -3… on a clash.
 */
export function manualKeys(d: PolicyDraft): Map<number, string> {
  const out = new Map<number, string>()
  const manual = d.destinations.flatMap((dest) => dest.rules.filter((r) => r.credential === 'manual').map((r) => ({ origin: dest.origin, r })))
  for (const { r } of manual) if (r.storedKey && !r.value) out.set(r.id, r.storedKey)
  const used = new Set(out.values())
  for (const { origin, r } of manual) {
    if (out.has(r.id)) continue
    const base = manualKey(origin, r.header)
    let k = fitKey(base, 1)
    for (let n = 2; used.has(k); n++) k = fitKey(base, n)
    used.add(k)
    out.set(r.id, k)
  }
  return out
}

export function ruleFromDraft(r: RuleDraft, policy = '', key = ''): EgressRule {
  const seconds = r.expiration.trim()
  return {
    header: r.header.trim(),
    ...(r.prefix ? { prefix: r.prefix } : {}),
    ...(r.credential === 'secret'
      ? { secretKeyRef: { name: r.secretName.trim(), key: r.secretKey.trim() } }
      : r.credential === 'manual'
        // Without a policy name (the server will pick it) there is no Secret name either.
        ? { secretKeyRef: policy ? { name: manualSecretName(policy), key } : ({ key } as { name: string; key: string }) }
        : r.credential === 'provider'
          ? { credentialProvider: { name: r.providerName.trim(), path: r.providerPath.trim() } }
          : { actorJwt: { audiences: splitAudiences(r.audiences), ...(seconds ? { expirationSeconds: Number(seconds) } : {}) } }),
  }
}

/** Always written as `rules`; the deprecated `authentication` is dropped. */
export function destinationFromDraft(d: DestinationDraft, policy = '', keys = new Map<number, string>()): EgressDestination {
  const origin = d.origin.trim()
  return d.rules.length ? { origin, rules: d.rules.map((r) => ruleFromDraft(r, policy, keys.get(r.id))) } : { origin }
}

export function specFromDraft(d: PolicyDraft) {
  const keys = manualKeys(d)
  return { destinations: d.destinations.map((x) => destinationFromDraft(x, d.name.trim(), keys)) }
}

/** The resource to send; an edit keeps the loaded object (resourceVersion, labels, tlsPassthrough, unknown fields). */
export function resourceFromDraft(d: PolicyDraft, existing?: EgressPolicyCR): EgressPolicyCR {
  const name = d.name.trim()
  const namespace = d.namespace.trim()
  const res: EgressPolicyCR = {
    ...existing,
    apiVersion: API_VERSION,
    kind: 'EgressPolicy',
    metadata: { ...existing?.metadata, name, namespace },
    spec: { ...existing?.spec, ...specFromDraft(d) },
  }
  delete res.status
  return JSON.parse(JSON.stringify(res)) as EgressPolicyCR
}

// ---------- validation (kagent's rules) ----------

export const LIMITS = {
  destinations: 64, rules: 16, origin: 270, header: 256, prefix: 256, audiences: 16, audience: 512, minExp: 300, maxExp: 3600,
  providerName: 253, providerPath: 512, typedValues: 64,
  /** A policy with typed-in values: its Secret's name (the policy's plus the suffix) must fit in 253 (the server's manualsecret.MaxPolicyName). */
  typedPolicyName: 253 - manualSecretName('').length,
}
const LABEL = '[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?'
const PORT = '(:([1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?'
const ORIGIN = new RegExp(`^https?://(\\*\\.(${LABEL}\\.)+|(${LABEL}\\.)*)[a-z]([-a-z0-9]{0,61}[a-z0-9])?${PORT}$`)
const PROVIDER_NAME = new RegExp(`^${LABEL}(\\.${LABEL})*$`)
const PROVIDER_PATH = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/
/** Provider names kagent keeps for Kubernetes Secrets and for itself. */
const isReservedProvider = (name: string) => name === 'k8s.io' || name === 'kagent.dev' || name.endsWith('.kagent.dev')
const HEADER_TOKEN = /^[!#$%&'*+.^_|~0-9A-Za-z-]+$/
// Tab is allowed; every other control character is not.
// eslint-disable-next-line no-control-regex
const PREFIX_TEXT = /^[^\x00-\x08\x0a-\x1f\x7f]*$/
// A typed-in value: no control character at all, tab included. The egress gateway refuses to send one, and the
// agent's request fails instead (the server's manualsecret.checkInput).
// eslint-disable-next-line no-control-regex
const VALUE_CONTROL = /[\x00-\x1f\x7f]/
export const BLOCKED_HEADERS = ['host', 'connection', 'content-length', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'keep-alive', 'proxy-authorization', 'proxy-authenticate', 'cookie']
export const RESERVED_AUDIENCE = 'kagent-runtime'
export const isWildcard = (origin: string) => origin.includes('*')

function originProblems(origin: string): string[] {
  if (!origin) return ['Enter an origin.']
  if (origin.length > LIMITS.origin || !ORIGIN.test(origin)) return ['Use a scheme and host, like https://api.example.com. No path, IP or user.']
  return []
}

function ruleProblems(r: EgressRule): string[] {
  const p: string[] = []
  if (!r.header) p.push('Enter a header name.')
  else if (r.header.length > LIMITS.header || !HEADER_TOKEN.test(r.header)) p.push('The header name has characters that are not allowed.')
  else if (BLOCKED_HEADERS.includes(r.header.toLowerCase())) p.push(`The ${r.header} header can't carry a credential.`)
  if (r.prefix !== undefined && (r.prefix.length > LIMITS.prefix || !PREFIX_TEXT.test(r.prefix))) p.push('The prefix is too long or has control characters.')
  if (r.secretKeyRef && (!r.secretKeyRef.name || !r.secretKeyRef.key)) p.push('Enter the Secret name and key.')
  if (r.actorJwt) {
    const { audiences, expirationSeconds: exp } = r.actorJwt
    if (audiences.length === 0) p.push('Add at least one audience.')
    if (audiences.length > LIMITS.audiences) p.push(`Use at most ${LIMITS.audiences} audiences.`)
    if (audiences.some((a) => a.length > LIMITS.audience)) p.push(`Each audience needs 1 to ${LIMITS.audience} characters.`)
    if (new Set(audiences).size !== audiences.length) p.push('Each audience must be different.')
    if (audiences.includes(RESERVED_AUDIENCE)) p.push(`The ${RESERVED_AUDIENCE} audience is reserved.`)
    if (exp !== undefined && (!Number.isInteger(exp) || exp < LIMITS.minExp || exp > LIMITS.maxExp)) {
      p.push(`Token lifetime must be ${LIMITS.minExp} to ${LIMITS.maxExp} seconds.`)
    }
  }
  if (r.credentialProvider) {
    const { name, path } = r.credentialProvider
    if (!name) p.push('Enter the provider name.')
    else if (name.length > LIMITS.providerName || !PROVIDER_NAME.test(name)) p.push('The provider name must be a lowercase DNS name, like vault.example.com.')
    else if (isReservedProvider(name)) p.push('This provider name is reserved.')
    if (!path) p.push('Enter the provider path.')
    else if (path.length > LIMITS.providerPath || !PROVIDER_PATH.test(path)) {
      p.push('The provider path uses letters, numbers, dots, hyphens and underscores, in parts split by a slash.')
    }
  }
  return p
}

export interface DraftIssues {
  policy: string[]
  /** By destination id: problems with the origin and the rule list. */
  destinations: Record<number, string[]>
  /** By rule id. */
  rules: Record<number, string[]>
  count: number
}

/** `nameOptional`: a new policy made with an agent, named by the server when its name is blank. `passthrough`: how
 * many host:port pairs the policy being edited passes through (passthroughGrants), which a save keeps. */
export function draftIssues(d: PolicyDraft, isNew: boolean, nameOptional = false, passthrough = 0): DraftIssues {
  const policy: string[] = []
  if (isNew) {
    const name = d.name.trim()
    const n = !nameOptional ? subdomainProblem(name, 'name') : name ? labelProblem(name, 'policy name') : undefined
    if (n) policy.push(n)
    const ns = labelProblem(d.namespace.trim(), 'namespace')
    if (ns) policy.push(ns)
  }
  const spec = specFromDraft(d)
  if (spec.destinations.length + passthrough === 0) policy.push('Add at least one destination.')
  if (spec.destinations.length + passthrough > LIMITS.destinations) {
    policy.push(`Use at most ${LIMITS.destinations} destinations${passthrough ? `, counting the ${passthrough} passed through` : ''}.`)
  }
  const origins = spec.destinations.map((x) => x.origin).filter(Boolean)
  const repeated = origins.find((o, i) => origins.indexOf(o) !== i)
  if (repeated) policy.push(`${repeated} is listed twice.`)
  // One Secret holds every typed-in value (the server's manualsecret.MaxKeys).
  const typed = new Set(manualKeys(d).values()).size
  if (typed > LIMITS.typedValues) policy.push(`Use at most ${LIMITS.typedValues} typed-in values in one policy.`)
  if (typed > 0 && d.name.trim().length > LIMITS.typedPolicyName) {
    policy.push(`A policy with typed-in values can have a name of at most ${LIMITS.typedPolicyName} characters.`)
  }

  const destinations: Record<number, string[]> = {}
  const rules: Record<number, string[]> = {}
  let count = policy.length
  d.destinations.forEach((row, i) => {
    const dest = spec.destinations[i]
    const p = [...originProblems(dest.origin)]
    const rs = dest.rules ?? []
    if (rs.length > LIMITS.rules) p.push(`Use at most ${LIMITS.rules} rules.`)
    if (rs.length > 0 && isWildcard(dest.origin)) p.push("A wildcard origin can't have rules.")
    if (p.length) destinations[row.id] = p
    count += p.length
    row.rules.forEach((rule, j) => {
      const rp = rule.credential === 'manual' ? ruleProblems({ ...rs[j], secretKeyRef: undefined }) : ruleProblems(rs[j])
      if (rule.credential === 'manual') {
        if (!rule.value && !rule.storedKey) rp.push('Enter the value.')
        if (VALUE_CONTROL.test(rule.value)) rp.push("The value can't contain line breaks, tabs or other control characters.")
        if (rule.value.length > 16384) rp.push('The value is too long.')
      }
      const h = rs[j].header.toLowerCase()
      if (h && rs.slice(0, j).some((r) => r.header.toLowerCase() === h)) rp.push(`Another rule already sets the ${rs[j].header} header.`)
      if (rp.length) rules[rule.id] = rp
      count += rp.length
    })
  })
  return { policy, destinations, rules, count }
}

// ---------- writes ----------

/** The values typed into "Enter value" rules, by Secret key. */
function typedValues(d: PolicyDraft, keys: Map<number, string>): Record<string, string> {
  const values: Record<string, string> = {}
  for (const dest of d.destinations) for (const r of dest.rules) if (r.credential === 'manual' && r.value) values[keys.get(r.id)!] = r.value
  return values
}

/** A policy to be made along with an agent (POST /api/v1/agents), where the server names its Secret. */
export const newPolicyRequest = (d: PolicyDraft) =>
  ({ name: d.name.trim(), destinations: specFromDraft({ ...d, name: '' }).destinations, values: typedValues(d, manualKeys(d)) })

/** What a save did: the policy's ref, and the typed-in secret's error if only that part failed. */
export interface SaveResult {
  namespace: string
  name: string
  secretError?: unknown
}

/**
 * What a save writes to the policy's typed-in Secret, or null when it writes nothing: every key the rules
 * reference, each once (rules may share one), and the values typed now. The server keeps these Secrets only in
 * the app's namespace and its endpoint is addressed by policy name, so a policy of another namespace never
 * writes one: a save of other-ns/foo would otherwise replace the Secret of <appNs>/foo. A value typed into
 * such a policy is refused rather than dropped.
 */
export function secretWrite(d: PolicyDraft, existing: EgressPolicyCR | undefined, appNs: string): { keys: string[]; values: Record<string, string> } | null {
  const name = d.name.trim()
  const keys = manualKeys(d)
  const values = typedValues(d, keys)
  if (d.namespace.trim() !== appNs) {
    if (Object.keys(values).length > 0) throw new Error(`Typed-in values are kept only for policies in ${appNs}.`)
    return null
  }
  const hadManual = !!existing && (existing.spec.destinations ?? []).some((x) =>
    destinationRules(x).some((r) => r.secretKeyRef?.name === manualSecretName(name)))
  return keys.size > 0 || hadManual ? { keys: [...new Set(keys.values())], values } : null
}

/**
 * The Secret writes around the update of an existing policy. `first`, before the update, holds every key the
 * new rules use and keeps what else is stored (`stored`: the Secret's keys now). `after`, once the update has
 * succeeded, is the list without those others, or null when there are none. Removed before the update, a key
 * was gone while the policy in the cluster still pointed at it if the update then failed; and a key another
 * editor had just added was lost to a save that then failed on that very conflict.
 * The Secret holds at most LIMITS.typedValues keys: when both sets do not fit, the old keys go first.
 */
export function secretSteps(keys: string[], stored: string[]): { first: string[]; after: string[] | null } {
  const others = stored.filter((k) => !keys.includes(k))
  return others.length === 0 || keys.length + others.length > LIMITS.typedValues ? { first: keys, after: null } : { first: [...keys, ...others], after: keys }
}

/**
 * Saves the policy and the values typed into its "Enter value" rules. The Secret is owned by the policy, so
 * the policy must exist first: a new policy is created and then its Secret written. An existing one gets its
 * Secret first, so the updated rules never point at a key that is not there yet, and the keys they no longer
 * use are removed after the update (see secretSteps). `appNs` is the namespace the server keeps typed-in
 * values in (see secretWrite).
 */
export async function savePolicy(d: PolicyDraft, appNs: string, existing?: EgressPolicyCR): Promise<SaveResult> {
  const res = resourceFromDraft(d, existing)
  const ref = { namespace: res.metadata.namespace ?? '', name: res.metadata.name }
  const body = { ref, resource: wrap('EgressPolicy', res) }
  const secret = secretWrite(d, existing, appNs)
  const put = (keys: string[], values: Record<string, string>) => api.putEgressSecret(ref.name, ref.namespace, keys, values)
  const writeSecret = () => put(secret!.keys, secret!.values)
  if (existing) {
    let after: string[] | null = null
    if (secret) {
      const steps = secretSteps(secret.keys, (await api.egressSecret(ref.name, ref.namespace)).keys ?? [])
      await put(steps.first, secret.values)
      after = steps.after
    }
    await svc().updateEgressPolicy(body)
    if (after) {
      // The policy is saved either way. Tried twice: nothing writes this Secret again once no rule uses it.
      try {
        await put(after, {}).catch(() => put(after, {}))
      } catch (secretError) {
        return { ...ref, secretError }
      }
    }
    return ref
  }
  await svc().createEgressPolicy(body)
  if (secret) {
    try {
      await writeSecret()
    } catch (secretError) {
      return { ...ref, secretError }
    }
  }
  return ref
}

/** Which typed-in keys hold a value (for "set" / "missing" on the policy page). */
export function useEgressSecret(policy: string, namespace: string, enabled: boolean) {
  return useQuery({ queryKey: ['egressSecret', namespace, policy], queryFn: () => api.egressSecret(policy, namespace), enabled: enabled && !!policy })
}

export const deletePolicy = (namespace: string, name: string) => svc().deleteEgressPolicy({ ref: { namespace, name } })

// ---------- applied state ----------

interface AppliedCondition {
  status: string
  reason?: string
  message?: string
  observedGeneration?: number
}

/**
 * This policy's share of an agent's EgressPoliciesApplied condition (which covers all of its policies), as
 * kagent reads it: a conflict holds back every grant, an issue naming only other policies does not count
 * against this one, and a condition from an older generation has not been evaluated yet.
 */
export function appliedState(a: AgentCR, p: { namespace?: string; name: string }): { tone: 'ok' | 'bad' | 'idle'; label: string } {
  const c = condition(a, 'EgressPoliciesApplied') as AppliedCondition | undefined
  const generation = (a.metadata as { generation?: number }).generation
  if (!c || (generation !== undefined && c.observedGeneration !== undefined && c.observedGeneration < generation)) {
    return { tone: 'idle', label: 'Not reported yet' }
  }
  if (c.status === 'True') return { tone: 'ok', label: 'Applied' }
  const msg = c.message ?? ''
  const tag = `${p.namespace}/${p.name}: `
  const namesThis = msg.startsWith(tag) || msg.includes(`; ${tag}`)
  if (c.reason !== 'EgressGrantConflict' && !namesThis && /(?:^|; )[a-z0-9.-]+\/[a-z0-9.-]+: /.test(msg)) return { tone: 'ok', label: 'Applied' }
  return { tone: 'bad', label: ['Not applied', c.reason, c.message].filter(Boolean).join(': ') }
}

/** Whether any rule holds a typed value not saved yet (that alone makes the form dirty). */
export const hasTypedValues = (d: PolicyDraft) => d.destinations.some((x) => x.rules.some((r) => r.credential === 'manual' && !!r.value))

/**
 * After a save: typed values are gone from the form and each typed-in rule remembers its stored key. A rule
 * that is no longer typed-in forgets its key: the save removed it from the Secret, or handed it to another
 * rule, whose value it would read if it were switched back. It forgets a value typed before the switch too.
 */
export function afterSave(d: PolicyDraft): PolicyDraft {
  const keys = manualKeys(d)
  return {
    ...d,
    destinations: d.destinations.map((x) => ({
      ...x,
      rules: x.rules.map((r) => (r.credential === 'manual' ? { ...r, value: '', storedKey: keys.get(r.id) ?? r.storedKey }
        // Another kind of rule keeps neither: a value typed before the switch was not saved, and would be if the
        // rule were switched back and saved again.
        : r.storedKey || r.value ? { ...r, storedKey: '', value: '' } : r)),
    })),
  }
}

/** What a draft would write as the policy's spec: two drafts with the same key differ in nothing a save sends,
 * except typed values. */
export const specKey = (d: PolicyDraft) => JSON.stringify(specFromDraft(d))

/**
 * The form after a newer copy of the policy arrives: `next` (the new copy) only while nothing in the form is
 * unsaved. A value typed over a stored one leaves the spec as it was, so it is asked about on its own.
 */
export const reloadedDraft = (cur: PolicyDraft, base: PolicyDraft, next: PolicyDraft): PolicyDraft =>
  specKey(cur) === specKey(base) && !hasTypedValues(cur) ? next : cur
