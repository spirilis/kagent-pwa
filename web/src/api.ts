// The app's own small JSON API (/api/v1: info, whoami). Everything about kagent itself goes through the
// controller's gRPC-Web API instead (rpc.ts). Every path is same-origin.
// Every call goes through watched() so the connection banner (net.ts) sees slow and failed requests.
import { Code, ConnectError } from '@connectrpc/connect'
import { useQuery } from '@tanstack/react-query'
import { authorizedFetch } from './auth'
import type { AgentSpec, EgressDestination } from './kagentApi'
import { watched } from './net'

export interface Problem {
  status: number
  code: string
  title: string
  detail?: string
  fields?: Record<string, string>
}

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly problem?: Problem

  constructor(status: number, message: string, problem?: Problem) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = problem?.code ?? ''
    this.problem = problem
  }
}

export const isUnauthorized = (err: unknown) =>
  (err instanceof ApiError && err.status === 401) || (err instanceof ConnectError && err.code === Code.Unauthenticated)

export function errorText(err: unknown): string {
  if (err instanceof ConnectError) {
    if (err.code === Code.Unavailable) return 'The kagent controller could not be reached'
    return err.rawMessage || Code[err.code]
  }
  if (err instanceof ApiError) {
    const fields = err.problem?.fields ? Object.values(err.problem.fields).join('; ') : ''
    return [err.message, fields].filter(Boolean).join(': ')
  }
  // fetch rejects with a TypeError ("Failed to fetch") when no answer arrives at all.
  if (err instanceof TypeError) return 'The server could not be reached (no connection?)'
  return err instanceof Error ? err.message : String(err)
}

export interface Provider {
  name: string
  displayName: string
  type: 'github' | 'oidc' | string
}

export interface Info {
  service: string
  version: string
  auth: { oauth: boolean; local: boolean; disabled: boolean; issuer?: string; uiClientId?: string; providers?: Provider[] }
  /** The one namespace the app works in. */
  namespace: string
  /** Whether the server can write typed-in egress credentials to a Secret (it needs the Kubernetes API). */
  manualSecrets: boolean
  /** The agent (in namespace) that writes chat titles; empty when titling is off. */
  titlerAgent?: string
  /** The browser's title polling: interval, and how many requests it may have outstanding. */
  titler?: { pollMs: number; maxOutstanding: number }
}

/** Which keys of a policy's <policy>-userui-manual Secret hold a value; values never come back. */
export interface EgressSecretState {
  name: string
  namespace: string
  exists: boolean
  keys: string[]
}

/** A header on a new RemoteMCPServer created along with an agent. */
export interface NewMCPHeader {
  name: string
  value: string
  secret?: boolean
}

/** A new RemoteMCPServer created along with an agent. */
export interface NewMCPServer {
  name: string
  description: string
  url: string
  protocol: 'STREAMABLE_HTTP' | 'SSE'
  headers?: NewMCPHeader[]
}

/** What POST /api/v1/agents takes: the agent, an egress policy, and/or new MCP servers to make and attach. */
export interface NewAgent {
  name: string
  spec: AgentSpec
  egressPolicy?: {
    /** Blank: the server names it after the agent. */
    name: string
    /** A typed-in credential's secretKeyRef has only a key: the server adds the policy's own Secret. */
    destinations: EgressDestination[]
    values: Record<string, string>
  }
  mcpServers?: NewMCPServer[]
}

export interface CreatedAgent {
  namespace: string
  name: string
  egressPolicy?: string
  mcpServers?: string[]
}

export interface MCPBindingDraft {
  server: string
  tools?: string[]
  requireApproval?: boolean
}

export interface NewMCPServerDraft {
  name: string
  description: string
  url: string
  protocol: 'STREAMABLE_HTTP' | 'SSE' | string
  headers?: NewMCPHeader[]
}

export interface EgressRuleDraft {
  header: string
  prefix?: string
  credential: 'manual' | 'secret' | 'provider' | 'jwt' | string
  secretName?: string
  secretKey?: string
  providerName?: string
  providerPath?: string
  audiences?: string[]
  expiration?: number
  note?: string
}

export interface EgressDestinationDraft {
  origin: string
  rules?: EgressRuleDraft[]
}

export interface NewEgressPolicyDraft {
  name?: string
  destinations: EgressDestinationDraft[]
}

export interface AgentDraft {
  summary: string
  name: string
  description: string
  harness: string
  modelConfig: string
  systemPrompt: string
  mcpBindings?: MCPBindingDraft[]
  newMcpServers?: NewMCPServerDraft[]
  existingEgressPolicies?: string[]
  newEgressPolicy?: NewEgressPolicyDraft | null
}

export interface GenerateAgentRequest {
  prompt: string
  draft?: AgentDraft
}

export interface GenerateAgentResponse {
  draft: AgentDraft
  warnings?: string[]
}

export type GenEvent =
  | { type: 'prompt'; text: string }
  | { type: 'status'; phase?: string; message?: string }
  | { type: 'session'; chat?: string; phase?: string; message?: string }
  | { type: 'tool_call'; id?: string; name?: string; args?: unknown }
  | { type: 'tool_result'; id?: string; name?: string; response?: unknown; isError?: boolean }
  | { type: 'text'; artifactId?: string; text: string; append?: boolean }
  | { type: 'result'; result: GenerateAgentResponse }
  | { type: 'error'; code?: string; detail?: string }

/** auth.kagent.dev/User: who the server says you are. */
export interface User {
  apiGroup: 'auth.kagent.dev'
  kind: 'User'
  name: string
  groups: string[]
  provider: string
  issuer: string
  subject: string
  username?: string
  email?: string
  emailVerified?: boolean
  displayName?: string
}

export interface WhoAmI {
  user: User
  controller?: { mode: string; userIdClaim: string; userId: string; userIdFrom: string }
}

async function failure(res: Response): Promise<ApiError> {
  let problem: Problem | undefined
  let message = `${res.status} ${res.statusText}`
  try {
    const body = await res.json()
    if (body && typeof body === 'object' && 'code' in body) {
      problem = body as Problem
      message = problem.detail || problem.title || message
    }
  } catch {
    // not JSON
  }
  return new ApiError(res.status, message, problem)
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, headers: {} }
  if (body !== undefined) {
    init.body = JSON.stringify(body)
    ;(init.headers as Record<string, string>)['Content-Type'] = 'application/json'
  }
  const res = await watched(() => authorizedFetch(path, init))
  if (!res.ok) throw await failure(res)
  if (res.status === 204) return undefined as T
  return (await res.json()) as T
}

export async function getInfo(): Promise<Info> {
  const res = await watched(() => fetch('/api/v1/info'))
  if (!res.ok) throw await failure(res)
  return res.json()
}

async function generateAgentStream(
  req: GenerateAgentRequest,
  onEvent: (ev: GenEvent) => void,
  signal?: AbortSignal,
): Promise<GenerateAgentResponse> {
  // Call authorizedFetch directly so watched() never raises the "Waiting for the server…" banner.
  const res = await authorizedFetch('/api/v1/agents/generate', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify(req),
    signal,
  })
  if (!res.ok) throw await failure(res)
  const ct = res.headers.get('content-type') ?? ''
  if (ct.includes('application/json')) {
    return (await res.json()) as GenerateAgentResponse
  }
  if (!res.body) throw new ApiError(502, 'Empty stream from generator')
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let finalResult: GenerateAgentResponse | undefined

  const handleChunk = (block: string) => {
    const lines = block.split('\n')
    const dataLines: string[] = []
    for (const line of lines) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
    if (!dataLines.length) return
    const raw = dataLines.join('\n')
    let ev: GenEvent
    try {
      ev = JSON.parse(raw) as GenEvent
    } catch {
      return
    }
    if (ev.type === 'error') {
      throw new ApiError(502, ev.detail || 'Agent generation failed', {
        status: 502,
        code: ev.code || 'generator_error',
        title: 'Agent generation failed',
        detail: ev.detail,
      })
    }
    if (ev.type === 'result') {
      finalResult = ev.result
    }
    onEvent(ev)
  }

  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true }).replaceAll('\r\n', '\n')
      let sep = buf.indexOf('\n\n')
      while (sep >= 0) {
        const block = buf.slice(0, sep)
        buf = buf.slice(sep + 2)
        if (block.trim()) handleChunk(block)
        sep = buf.indexOf('\n\n')
      }
    }
    buf += decoder.decode().replaceAll('\r\n', '\n')
    if (buf.trim()) handleChunk(buf)
  } finally {
    reader.releaseLock()
  }

  if (!finalResult) throw new ApiError(502, 'The generator stream ended before returning a draft')
  return finalResult
}

export const api = {
  whoami: () => call<WhoAmI>('GET', '/api/v1/whoami'),
  /** `namespace` is the policy's: the server answers only for its own, the app's. */
  egressSecret: (policy: string, namespace: string) =>
    call<EgressSecretState>('GET', `/api/v1/egress-secrets/${encodeURIComponent(policy)}?namespace=${encodeURIComponent(namespace)}`),
  createAgent: (agent: NewAgent) => call<CreatedAgent>('POST', '/api/v1/agents', agent),
  generateAgent: (req: GenerateAgentRequest) => call<GenerateAgentResponse>('POST', '/api/v1/agents/generate', req),
  generateAgentStream,
  credentialProviders: () => call<{ names: string[] }>('GET', '/api/v1/credential-providers'),
  /** keys: every key the policy's typed-in rules use (others are removed); values: only new or changed ones. */
  putEgressSecret: (policy: string, namespace: string, keys: string[], values: Record<string, string>) =>
    call<EgressSecretState>('PUT', `/api/v1/egress-secrets/${encodeURIComponent(policy)}`, { namespace, keys, values }),
}

/** /api/v1/info, once per page load (the gate already fetched it; this is for the screens that need it). */
export const useInfo = () => useQuery({ queryKey: ['info'], queryFn: getInfo, staleTime: Infinity })

/** The credential provider names to choose from; empty (also while loading, or on an error): the user types one. */
export const useCredentialProviders = () =>
  useQuery({ queryKey: ['credentialProviders'], queryFn: api.credentialProviders, staleTime: Infinity }).data?.names ?? []

/** The namespace every screen works in (kagent unless the server says otherwise). */
export const useAppNamespace = () => useInfo().data?.namespace || 'kagent'
