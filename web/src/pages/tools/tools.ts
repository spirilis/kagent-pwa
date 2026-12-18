// Tools: MCP servers, the templates and inline agents that bind them, and the writes behind the switches.
// Every write is read-modify-write on a fresh Get, one at a time per resource, so two quick taps never send a
// stale resourceVersion; the whole object goes back, so fields the PWA does not know survive.
import { useQuery } from '@tanstack/react-query'
import { AgentService } from '../../gen/kagent/api/v1/agents_pb'
import { AgentTemplateService } from '../../gen/kagent/api/v1/agent_templates_pb'
import { ToolService, type ToolServer } from '../../gen/kagent/api/v1/tools_pb'
import {
  everyPage,
  isReady,
  unwrap,
  wrap,
  type AgentCR,
  type AgentTemplateCR,
  type McpToolBinding,
  type RemoteMCPServerCR,
  type ToolBinding,
} from '../../kagentApi'
import { rpc } from '../../rpc'

export const KAGENT_GROUP = 'api.kagent.dev'
const REMOTE_KIND = 'RemoteMCPServer'

// ---------- names ----------

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/
const DNS_SUBDOMAIN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/

/** Why a DNS-1123 label (a namespace, a server name) is refused, or undefined. */
export function labelProblem(v: string, what: string): string | undefined {
  if (!v) return `Enter a ${what}.`
  if (v.length > 63 || !DNS_LABEL.test(v)) return `The ${what} must be lowercase letters, digits and '-', start and end with a letter or digit, at most 63 characters.`
  return undefined
}

/** Why a DNS-1123 subdomain (a resource name) is refused, or undefined. */
export function subdomainProblem(v: string, what: string): string | undefined {
  if (!v) return `Enter a ${what}.`
  if (v.length > 253 || !DNS_SUBDOMAIN.test(v)) return `The ${what} must be lowercase letters, digits, '-' and '.', starting and ending with a letter or digit.`
  return undefined
}

/** "ns/name" split into its parts. */
export function splitRef(ref: string): { namespace: string; name: string } {
  const i = ref.indexOf('/')
  return i < 0 ? { namespace: '', name: ref } : { namespace: ref.slice(0, i), name: ref.slice(i + 1) }
}

export const kindOf = (groupKind: string) => groupKind.split('.')[0] || groupKind
export const isRemoteMcp = (s: ToolServer) => kindOf(s.groupKind) === REMOTE_KIND

/** A JSON round trip: drops undefined fields before an object goes into a StructuredObject. */
const plain = <T,>(o: T): T => JSON.parse(JSON.stringify(o)) as T

// ---------- queries ----------

/** Every tool server; `poll` decides, from the latest list, whether (and how often) to look again. */
export function useToolServers(poll?: (servers: ToolServer[] | undefined) => number | false) {
  return useQuery({
    queryKey: ['toolServers'],
    queryFn: async () => (await rpc(ToolService).listToolServers({})).toolServers,
    refetchInterval: (q) => (poll ? poll(q.state.data) : false),
  })
}

/** Every agent, in every namespace (all pages). */
export async function listAgents(): Promise<AgentCR[]> {
  const all = await everyPage(async (page) => {
    const r = await rpc(AgentService).listAgents({ page })
    return { items: r.agents, next: r.page?.nextPageToken }
  })
  return all.map((a) => unwrap<AgentCR>(a.resource)).filter((a): a is AgentCR => !!a)
}

/** Every agent template, in every namespace (all pages). */
export async function listTemplates(): Promise<AgentTemplateCR[]> {
  const all = await everyPage(async (page) => {
    const r = await rpc(AgentTemplateService).listAgentTemplates({ page })
    return { items: r.agentTemplates, next: r.page?.nextPageToken }
  })
  return all.map((t) => unwrap<AgentTemplateCR>(t.resource)).filter((t): t is AgentTemplateCR => !!t)
}

export function useTemplates() {
  return useQuery({ queryKey: ['agentTemplates'], queryFn: listTemplates })
}

/**
 * `fresh`: read it again when the page opens, however recently it was cached. For an edit form, which keeps what
 * it first loaded and refuses to save over a newer copy: it waits for that read (`isFetchedAfterMount`), so it
 * does not start from a copy that a change made on another page has already left behind.
 */
export function useTemplate(namespace: string, name: string, enabled = true, fresh = false) {
  return useQuery({
    queryKey: ['agentTemplate', namespace, name],
    queryFn: () => getTemplate(namespace, name),
    enabled,
    refetchOnMount: fresh ? 'always' : true,
  })
}

/** `fresh`: as for useTemplate. */
export function useAgent(namespace: string, name: string, fresh = false) {
  return useQuery({
    queryKey: ['agent', namespace, name],
    queryFn: () => getAgent(namespace, name),
    refetchOnMount: fresh ? 'always' : true,
    // A new agent is not ready at once.
    refetchInterval: (q) => (q.state.data && !isReady(q.state.data) ? 4_000 : false),
  })
}

async function getTemplate(namespace: string, name: string) {
  const r = await rpc(AgentTemplateService).getAgentTemplate({ ref: { namespace, name } })
  const t = unwrap<AgentTemplateCR>(r.agentTemplate?.resource)
  if (!t) throw new Error(`Agent template ${namespace}/${name} came back empty`)
  return t
}

export async function getAgent(namespace: string, name: string) {
  const r = await rpc(AgentService).getAgent({ ref: { namespace, name } })
  const a = unwrap<AgentCR>(r.agent?.resource)
  if (!a) throw new Error(`Agent ${namespace}/${name} came back empty`)
  return a
}

// ---------- serialised read-modify-write ----------

const chains = new Map<string, Promise<unknown>>()

/** Runs `job` after every earlier job for the same key has settled. */
function serial<T>(key: string, job: () => Promise<T>): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve()
  const next = prev.then(job, job)
  const tail = next.catch(() => undefined)
  chains.set(key, tail)
  void tail.then(() => chains.get(key) === tail && chains.delete(key))
  return next
}

/** Fetches the template, applies `change` to it and writes the whole object back. */
export function updateTemplateWith(namespace: string, name: string, change: (t: AgentTemplateCR) => AgentTemplateCR) {
  return serial(`AgentTemplate/${namespace}/${name}`, async () => {
    const next = plain(change(await getTemplate(namespace, name)))
    await rpc(AgentTemplateService).updateAgentTemplate({ ref: { namespace, name }, resource: wrap('AgentTemplate', next) })
  })
}

/** Fetches the agent, applies `change` to it and writes the whole object back. */
export function updateAgentWith(namespace: string, name: string, change: (a: AgentCR) => AgentCR) {
  return serial(`Agent/${namespace}/${name}`, async () => {
    const next = plain(change(await getAgent(namespace, name)))
    await rpc(AgentService).updateAgent({ ref: { namespace, name }, resource: wrap('Agent', next) })
  })
}

// ---------- tool bindings ----------

/** Whether a binding names this RemoteMCPServer; an empty namespace means the owner's own. */
export function bindsServer(b: ToolBinding, owner: string, server: { namespace: string; name: string }): boolean {
  const s = b.mcp?.server
  if (!s) return false
  const group = (s as { group?: string }).group ?? KAGENT_GROUP
  return s.name === server.name && (s.namespace || owner) === server.namespace && (s.kind || REMOTE_KIND) === REMOTE_KIND && group === KAGENT_GROUP
}

/** What the editor shows and sets for one server: null means not attached. */
export interface BindingState {
  tools: string[]
  requireApproval: boolean
}

export function bindingState(tools: ToolBinding[] | undefined, owner: string, server: { namespace: string; name: string }): BindingState | null {
  const b = tools?.find((t) => bindsServer(t, owner, server))?.mcp
  return b ? { tools: [...(b.tools ?? [])], requireApproval: !!b.requireApproval } : null
}

/**
 * The tool list with the binding for `server` set to `want` (null detaches). Every other binding, and the
 * matched binding's own server reference and unknown fields, are left as they were.
 */
export function withBinding(tools: ToolBinding[] | undefined, owner: string, server: { namespace: string; name: string }, want: BindingState | null): ToolBinding[] {
  const list = tools ?? []
  const at = list.findIndex((t) => bindsServer(t, owner, server))
  if (!want) return list.filter((t) => !bindsServer(t, owner, server))
  const mcp = (base: McpToolBinding): McpToolBinding => {
    const { tools: _t, requireApproval: _r, ...rest } = base
    void _t
    void _r
    return { ...rest, ...(want.tools.length ? { tools: [...want.tools] } : {}), ...(want.requireApproval ? { requireApproval: true } : {}) }
  }
  if (at < 0) {
    const ref = { kind: REMOTE_KIND, name: server.name, ...(server.namespace !== owner ? { namespace: server.namespace } : {}) }
    return [...list, { mcp: mcp({ server: ref }) }]
  }
  return list.map((t, i) => (i === at ? { ...t, mcp: mcp(t.mcp!) } : t))
}

/** The MCP servers (as "ns/name") a tool list binds. */
export function boundServers(tools: ToolBinding[] | undefined, owner: string): string[] {
  return (tools ?? []).filter((t) => t.mcp).map((t) => `${t.mcp!.server.namespace || owner}/${t.mcp!.server.name}`)
}

export const usesTemplate = (a: AgentCR, t: { namespace?: string; name: string }) =>
  a.metadata.namespace === t.namespace && a.spec.template.ref?.name === t.name

/** Who uses a template: agents made from it, and agents and other templates that call it as a sub-agent. */
export function templateUsers(agents: AgentCR[], templates: AgentTemplateCR[], t: { namespace?: string; name: string }): string[] {
  const asSubAgent = (tools: ToolBinding[] | undefined) => !!tools?.some((b) => b.subAgent?.templateRef?.name === t.name)
  return [
    ...agents.filter((a) => a.metadata.namespace === t.namespace && (usesTemplate(a, t) || asSubAgent(a.spec.template.inline?.tools))).map((a) => a.metadata.name),
    ...templates.filter((o) => o.metadata.namespace === t.namespace && o.metadata.name !== t.name && asSubAgent(o.spec.tools)).map((o) => `${o.metadata.name} (template)`),
  ]
}

/** "Used by a, b": why a template cannot be deleted. */
export const usedBy = (users: string[]) => `Used by ${users.join(', ')}`

/** Deletes a template nothing uses. kagent would delete one in use too, so both lists are read again first. */
export async function deleteUnusedTemplate(namespace: string, name: string) {
  // Every page of both: a user past the first hundred objects must still stop the delete.
  const [agents, templates] = await Promise.all([listAgents(), listTemplates()])
  const users = templateUsers(agents, templates, { namespace, name })
  if (users.length) throw new Error(`${usedBy(users)}: not deleted`)
  await rpc(AgentTemplateService).deleteAgentTemplate({ ref: { namespace, name } })
}

// ---------- servers ----------

export interface HeaderDraft {
  id: number
  name: string
  value: string
  secret: boolean
}

export interface ServerDraft {
  namespace: string
  name: string
  description: string
  url: string
  protocol: 'STREAMABLE_HTTP' | 'SSE'
  headers: HeaderDraft[]
}

const HEADER_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const BLOCKED_SECRET_HEADERS = ['host', 'connection', 'content-length', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'keep-alive', 'proxy-authorization', 'proxy-authenticate', 'cookie']

/** Every reason the server would be refused, keyed by field ("header-<id>" for a header row). */
export function serverProblems(d: ServerDraft): Record<string, string> {
  const p: Record<string, string> = {}
  const ns = labelProblem(d.namespace.trim(), 'namespace')
  if (ns) p.namespace = ns
  const name = labelProblem(d.name.trim(), 'name')
  if (name) p.name = name
  if (!d.description.trim()) p.description = 'Describe what the server offers; agents read it.'
  const url = d.url.trim()
  if (!url) p.url = 'Enter the server URL.'
  else {
    try {
      const u = new URL(url)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') p.url = 'Use an http:// or https:// URL.'
    } catch {
      p.url = 'Enter a full URL, like https://mcp.example.com/mcp.'
    }
  }
  if (d.headers.length > 64) p.headers = 'Use at most 64 headers.'
  const seen = new Set<string>()
  for (const h of d.headers) {
    const n = h.name.trim()
    let why: string | undefined
    if (!n) why = 'Enter the header name.'
    else if (n.length > 256) why = 'The header name is too long.'
    else if (h.secret && !HEADER_TOKEN.test(n)) why = 'The header name has characters that are not allowed.'
    else if (h.secret && BLOCKED_SECRET_HEADERS.includes(n.toLowerCase())) why = `The ${n} header cannot carry a secret.`
    else if (seen.has(n.toLowerCase())) why = `${n} is listed twice.`
    else if (!h.value) why = 'Enter a value.'
    if (n) seen.add(n.toLowerCase())
    if (why) p[`header-${h.id}`] = why
  }
  return p
}

/** The Secret that holds a new server's secret headers (created by the controller, owned by the server). */
export const headerSecretName = (server: string) => `${server}-headers`

/** A Secret key for a header: the ConfigMap-key charset, unique within the Secret. */
function secretKeys(headers: HeaderDraft[]): Map<number, string> {
  const used = new Set<string>()
  const keys = new Map<number, string>()
  for (const h of headers) {
    const base = h.name.trim().toLowerCase().replace(/[^-._a-z0-9]/g, '-').slice(0, 240) || 'header'
    let key = base
    for (let i = 2; used.has(key); i++) key = `${base}-${i}`
    used.add(key)
    keys.set(h.id, key)
  }
  return keys
}

/**
 * Creates the server. Secret header values travel as SecretMaterial: the controller creates one Opaque Secret
 * per material name in the server's namespace, owned by the server (so it goes when the server goes), but it
 * does not rewrite headersFrom, so each secret header references that Secret itself.
 */
export async function createServer(d: ServerDraft) {
  const namespace = d.namespace.trim()
  const name = d.name.trim()
  const secretName = headerSecretName(name)
  const keys = secretKeys(d.headers.filter((h) => h.secret))
  const cr: RemoteMCPServerCR = {
    apiVersion: 'api.kagent.dev/v1alpha3',
    kind: REMOTE_KIND,
    metadata: { name, namespace },
    spec: {
      description: d.description.trim(),
      url: d.url.trim(),
      protocol: d.protocol,
      ...(d.headers.length
        ? {
            headersFrom: d.headers.map((h) =>
              h.secret
                ? { name: h.name.trim(), valueFrom: { type: 'Secret', name: secretName, key: keys.get(h.id)! } }
                : { name: h.name.trim(), value: h.value },
            ),
          }
        : {}),
    },
  }
  const secrets = d.headers.filter((h) => h.secret).map((h) => ({ name: secretName, key: keys.get(h.id)!, value: h.value }))
  await rpc(ToolService).createToolServer({ type: REMOTE_KIND, ref: { namespace, name }, resource: wrap(REMOTE_KIND, plain(cr)), secrets })
  return { namespace, name }
}

export const deleteServer = (namespace: string, name: string) => rpc(ToolService).deleteToolServer({ ref: { namespace, name } })
