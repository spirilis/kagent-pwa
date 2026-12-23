// Pure helpers behind the AI agent generator's review/refine screen:
// - converting between the server's AgentDraft and editable form drafts
// - stripping ALL secret values before sending a draft back to the LLM for refinement
// - preserving user-typed secret values across refinements
// - building the POST /api/v1/agents payload and a redacted JSON preview
// - validating every resource before creating
import type {
  AgentDraft,
  EgressDestinationDraft,
  EgressRuleDraft,
  MCPBindingDraft,
  NewAgent,
  NewMCPServer,
  NewMCPServerDraft,
} from '../../api'
import type { AgentSpec, ToolBinding } from '../../kagentApi'
import {
  draftIssues,
  emptyDestination,
  newPolicyRequest,
  type DestinationDraft,
  type DraftIssues,
  type PolicyDraft,
  type RuleDraft,
} from '../egress/egress'
import { serverProblems, type HeaderDraft, type ServerDraft } from '../tools/tools'
import { MAX, emptyTemplate, nameProblem, templateProblems, templateSpec, type TemplateDraft } from './create'

export interface GeneratedServerEntry {
  id: number
  draft: ServerDraft
  attach: boolean
  requireApproval: boolean
}

export interface GeneratorEditorState {
  summary: string
  warnings: string[]
  name: string
  template: TemplateDraft
  harness: string
  existingPolicies: string[]
  withNewPolicy: boolean
  policy: PolicyDraft
  /** AI-provided hints for egress rules, keyed by RuleDraft.id. */
  ruleNotes: Record<number, string>
  newServers: GeneratedServerEntry[]
}

let nextId = 1

export function emptyGeneratedServer(namespace: string): GeneratedServerEntry {
  return {
    id: nextId++,
    draft: { namespace, name: '', description: '', url: '', protocol: 'STREAMABLE_HTTP', headers: [] },
    attach: true,
    requireApproval: false,
  }
}

export function newHeaderDraft(name = '', value = '', secret = false): HeaderDraft {
  return { id: nextId++, name, value, secret }
}

function toRuleDraft(r: EgressRuleDraft, manualEnabled: boolean): RuleDraft {
  const cred =
    r.credential === 'secret' || r.credential === 'provider' || r.credential === 'jwt'
      ? r.credential
      : manualEnabled
        ? 'manual'
        : 'secret'
  return {
    id: nextId++,
    header: r.header ?? '',
    prefix: r.prefix ?? '',
    credential: cred,
    secretName: r.secretName ?? '',
    secretKey: r.secretKey ?? '',
    value: '',
    storedKey: '',
    audiences: (r.audiences ?? []).join(', '),
    expiration: r.expiration ? String(r.expiration) : '',
    providerName: r.providerName ?? '',
    providerPath: r.providerPath ?? '',
  }
}

/** Converts an AgentDraft returned by POST /api/v1/agents/generate into editable editor state. */
export function draftToEditorState(
  draft: AgentDraft,
  warnings: string[],
  namespace: string,
  manualEnabled: boolean,
): GeneratorEditorState {
  const newServerMap = new Map<string, NewMCPServerDraft>()
  for (const s of draft.newMcpServers ?? []) {
    newServerMap.set(s.name, s)
  }

  const bindingByName = new Map<string, MCPBindingDraft>()
  const existingTools: ToolBinding[] = []
  for (const b of draft.mcpBindings ?? []) {
    bindingByName.set(b.server, b)
    if (!newServerMap.has(b.server)) {
      existingTools.push({
        mcp: {
          server: { kind: 'RemoteMCPServer', name: b.server },
          ...(b.tools?.length ? { tools: [...b.tools] } : {}),
          ...(b.requireApproval ? { requireApproval: true } : {}),
        },
      })
    }
  }

  const newServers: GeneratedServerEntry[] = (draft.newMcpServers ?? []).map((s) => {
    const binding = bindingByName.get(s.name)
    return {
      id: nextId++,
      draft: {
        namespace,
        name: s.name,
        description: s.description,
        url: s.url,
        protocol: s.protocol === 'SSE' ? 'SSE' : 'STREAMABLE_HTTP',
        headers: (s.headers ?? []).map((h) =>
          newHeaderDraft(h.name, h.secret ? '' : h.value ?? '', !!h.secret),
        ),
      },
      attach: binding !== undefined || true,
      requireApproval: !!binding?.requireApproval,
    }
  })

  const ruleNotes: Record<number, string> = {}
  const destinations: DestinationDraft[] = (draft.newEgressPolicy?.destinations ?? []).map((d) => {
    const rules = (d.rules ?? []).map((r) => {
      const rd = toRuleDraft(r, manualEnabled)
      if (r.note) ruleNotes[rd.id] = r.note
      return rd
    })
    return { id: nextId++, origin: d.origin, rules }
  })

  const template: TemplateDraft = {
    ...emptyTemplate(),
    description: draft.description ?? '',
    model: draft.modelConfig ?? '',
    systemPrompt: draft.systemPrompt ?? '',
    tools: existingTools,
  }

  return {
    summary: draft.summary ?? '',
    warnings: [...warnings],
    name: draft.name ?? '',
    template,
    harness: draft.harness ?? '',
    existingPolicies: [...(draft.existingEgressPolicies ?? [])],
    withNewPolicy: !!draft.newEgressPolicy && destinations.length > 0,
    policy: {
      name: draft.newEgressPolicy?.name ?? '',
      namespace,
      destinations: destinations.length ? destinations : [emptyDestination()],
    },
    ruleNotes,
    newServers,
  }
}

/**
 * Converts editable state back into an AgentDraft for follow-up AI refinement.
 * Secret values (manual egress rule values and secret MCP header values) are ALWAYS stripped
 * so credentials never leave the browser to the LLM.
 */
export function editorStateToDraft(state: GeneratorEditorState): AgentDraft {
  const mcpBindings: MCPBindingDraft[] = []
  for (const b of state.template.tools) {
    if (!b.mcp) continue
    mcpBindings.push({
      server: b.mcp.server.name,
      ...(b.mcp.tools?.length ? { tools: [...b.mcp.tools] } : {}),
      ...(b.mcp.requireApproval ? { requireApproval: true } : {}),
    })
  }
  for (const s of state.newServers) {
    const sn = s.draft.name.trim()
    if (s.attach && sn) {
      mcpBindings.push({
        server: sn,
        ...(s.requireApproval ? { requireApproval: true } : {}),
      })
    }
  }

  const newMcpServers: NewMCPServerDraft[] = state.newServers.map((s) => ({
    name: s.draft.name.trim(),
    description: s.draft.description.trim(),
    url: s.draft.url.trim(),
    protocol: s.draft.protocol,
    headers: s.draft.headers.map((h) => ({
      name: h.name.trim(),
      value: h.secret ? '' : h.value,
      ...(h.secret ? { secret: true } : {}),
    })),
  }))

  let newEgressPolicy: AgentDraft['newEgressPolicy'] = null
  if (state.withNewPolicy) {
    const destinations: EgressDestinationDraft[] = state.policy.destinations.map((d) => ({
      origin: d.origin.trim(),
      ...(d.rules.length
        ? {
            rules: d.rules.map((r): EgressRuleDraft => {
              const note = state.ruleNotes[r.id]
              const base: EgressRuleDraft = {
                header: r.header.trim(),
                ...(r.prefix ? { prefix: r.prefix } : {}),
                credential: r.credential,
                ...(note ? { note } : {}),
              }
              if (r.credential === 'secret') {
                return { ...base, secretName: r.secretName.trim(), secretKey: r.secretKey.trim() }
              }
              if (r.credential === 'provider') {
                return { ...base, providerName: r.providerName.trim(), providerPath: r.providerPath.trim() }
              }
              if (r.credential === 'jwt') {
                const audiences = r.audiences.split(/[\s,]+/).filter(Boolean)
                const exp = r.expiration.trim() ? Number(r.expiration.trim()) : undefined
                return { ...base, ...(audiences.length ? { audiences } : {}), ...(exp ? { expiration: exp } : {}) }
              }
              // manual: never include r.value!
              return base
            }),
          }
        : {}),
    }))
    newEgressPolicy = {
      ...(state.policy.name.trim() ? { name: state.policy.name.trim() } : {}),
      destinations,
    }
  }

  return {
    summary: state.summary,
    name: state.name.trim(),
    description: state.template.description.trim(),
    harness: state.harness,
    modelConfig: state.template.model,
    systemPrompt: state.template.systemPrompt,
    ...(mcpBindings.length ? { mcpBindings } : {}),
    ...(newMcpServers.length ? { newMcpServers } : {}),
    ...(state.existingPolicies.length ? { existingEgressPolicies: [...state.existingPolicies] } : {}),
    newEgressPolicy,
  }
}

const originHeaderKey = (origin: string, header: string) =>
  `${origin.trim().toLowerCase()}|${header.trim().toLowerCase()}`
const serverHeaderKey = (server: string, header: string) =>
  `${server.trim().toLowerCase()}|${header.trim().toLowerCase()}`

/**
 * Restores any secret values the user already typed in `prev` onto the refined draft `next`
 * whenever the matching (origin, header) egress rule or (server, header) MCP secret header still exists.
 */
export function mergePreservedSecrets(
  next: GeneratorEditorState,
  prev: GeneratorEditorState,
): GeneratorEditorState {
  const egressValues = new Map<string, string>()
  for (const d of prev.policy.destinations) {
    for (const r of d.rules) {
      if (r.credential === 'manual' && r.value) {
        egressValues.set(originHeaderKey(d.origin, r.header), r.value)
      }
    }
  }

  const mcpValues = new Map<string, string>()
  for (const s of prev.newServers) {
    for (const h of s.draft.headers) {
      if (h.secret && h.value) {
        mcpValues.set(serverHeaderKey(s.draft.name, h.name), h.value)
      }
    }
  }

  return {
    ...next,
    policy: {
      ...next.policy,
      destinations: next.policy.destinations.map((d) => ({
        ...d,
        rules: d.rules.map((r) => {
          if (r.credential !== 'manual' || r.value) return r
          const saved = egressValues.get(originHeaderKey(d.origin, r.header))
          return saved ? { ...r, value: saved } : r
        }),
      })),
    },
    newServers: next.newServers.map((s) => ({
      ...s,
      draft: {
        ...s.draft,
        headers: s.draft.headers.map((h) => {
          if (!h.secret || h.value) return h
          const saved = mcpValues.get(serverHeaderKey(s.draft.name, h.name))
          return saved ? { ...h, value: saved } : h
        }),
      },
    })),
  }
}

/** Builds the POST /api/v1/agents payload from the current editor state. */
export function buildCreatePayload(state: GeneratorEditorState, model: string): NewAgent {
  const existingTools = state.template.tools
  const newBindings: ToolBinding[] = state.newServers
    .filter((s) => s.attach && s.draft.name.trim())
    .map((s) => ({
      mcp: {
        server: { kind: 'RemoteMCPServer', name: s.draft.name.trim() },
        ...(s.requireApproval ? { requireApproval: true } : {}),
      },
    }))

  const tplSpec = templateSpec({ ...state.template, tools: [...existingTools, ...newBindings] }, model)
  const spec: AgentSpec = {
    template: { inline: tplSpec },
    harnessRef: { name: state.harness },
    ...(state.existingPolicies.length
      ? { egressPolicyRefs: state.existingPolicies.map((n) => ({ name: n })) }
      : {}),
  }

  const mcpServers: NewMCPServer[] = state.newServers.map((s) => ({
    name: s.draft.name.trim(),
    description: s.draft.description.trim(),
    url: s.draft.url.trim(),
    protocol: s.draft.protocol,
    ...(s.draft.headers.length
      ? {
          headers: s.draft.headers.map((h) => ({
            name: h.name.trim(),
            value: h.value,
            ...(h.secret ? { secret: true } : {}),
          })),
        }
      : {}),
  }))

  return {
    name: state.name.trim(),
    spec,
    ...(state.withNewPolicy ? { egressPolicy: newPolicyRequest(state.policy) } : {}),
    ...(mcpServers.length ? { mcpServers } : {}),
  }
}

/** Redacted preview JSON of all resources that Create agent will submit. */
export function buildPreviewJson(state: GeneratorEditorState, model: string): string {
  const payload = buildCreatePayload(state, model)
  const redacted = {
    agent: {
      name: payload.name,
      spec: payload.spec,
    },
    ...(payload.egressPolicy
      ? {
          egressPolicy: {
            name: payload.egressPolicy.name || `<auto: ${payload.name || 'agent'}>`,
            destinations: payload.egressPolicy.destinations,
            values: Object.fromEntries(
              Object.keys(payload.egressPolicy.values).map((k) => [k, '<redacted>']),
            ),
          },
        }
      : {}),
    ...(payload.mcpServers?.length
      ? {
          mcpServers: payload.mcpServers.map((s) => ({
            ...s,
            headers: s.headers?.map((h) => (h.secret ? { ...h, value: h.value ? '<redacted>' : '' } : h)),
          })),
        }
      : {}),
  }
  return JSON.stringify(redacted, null, 2)
}

export interface GeneratorProblems {
  agent: Record<string, string>
  policy?: DraftIssues
  servers: Record<number, Record<string, string>>
  count: number
}

export function generatorProblems(
  state: GeneratorEditorState,
  model: string,
  existingServerNames: string[],
): GeneratorProblems {
  const agent: Record<string, string> = templateProblems(state.template, model)
  const badName = nameProblem(state.name)
  if (badName) agent.name = badName
  if (!state.harness) agent.harness = 'Choose a harness.'
  const polCount = state.existingPolicies.length + (state.withNewPolicy ? 1 : 0)
  if (polCount > MAX.egressPolicies) agent.egress = `Use at most ${MAX.egressPolicies} egress policies.`

  const policy = state.withNewPolicy ? draftIssues(state.policy, true, true) : undefined

  const servers: Record<number, Record<string, string>> = {}
  const seen = new Set<string>()
  let serverCount = 0
  for (const s of state.newServers) {
    const sp = serverProblems(s.draft)
    const sn = s.draft.name.trim()
    if (sn && existingServerNames.includes(sn)) {
      sp.name = `An MCP server named ${sn} already exists.`
    } else if (sn && seen.has(sn)) {
      sp.name = `${sn} is listed twice.`
    }
    if (sn) seen.add(sn)
    if (Object.keys(sp).length) {
      servers[s.id] = sp
      serverCount += Object.keys(sp).length
    }
  }

  return {
    agent,
    policy,
    servers,
    count: Object.keys(agent).length + (policy?.count ?? 0) + serverCount,
  }
}
