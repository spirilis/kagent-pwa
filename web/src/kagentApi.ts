// kagent's resources as the PWA reads them. CRDs travel inside a StructuredObject ({apiVersion, kind,
// value: the whole object as JSON}); these types cover only the fields the PWA shows or edits, and every
// write sends the whole object back (with its resourceVersion), so fields the PWA does not know survive.
import { create, type JsonObject } from '@bufbuild/protobuf'
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt'
import { StructuredObjectSchema, type StructuredObject } from './gen/kagent/api/v1/common_pb'

export const API_VERSION = 'api.kagent.dev/v1alpha3'

export interface Meta {
  name: string
  namespace?: string
  resourceVersion?: string
  /** Bumped by every change to the spec (not by status writes). */
  generation?: number
  creationTimestamp?: string
  [k: string]: unknown
}

export interface Condition {
  type: string
  status: 'True' | 'False' | 'Unknown'
  reason?: string
  message?: string
}

export interface CR<Spec, Status = { conditions?: Condition[] }> {
  apiVersion: string
  kind: string
  metadata: Meta
  spec: Spec
  status?: Status
}

export interface McpToolBinding {
  server: { group?: string; kind: string; name: string; namespace?: string }
  tools?: string[] // omitted: every tool the server offers
  requireApproval?: boolean
}

export interface ToolBinding {
  mcp?: McpToolBinding
  subAgent?: { name: string; description?: string; templateRef: { name: string } }
}

export interface ArtifactSource {
  oci?: string
  git?: { url: string; commit: string }
  bucket?: { s3: { endpoint: string; bucket: string; key: string; versionId?: string; region?: string } }
  path?: string
}

export interface AgentTemplateSpec {
  description?: string
  modelConfig?: { name: string; namespace?: string; group?: string; kind?: string }
  systemPrompt?: string
  systemPromptFrom?: { name: string; key: string }
  outputSchema?: unknown
  outputSchemaFrom?: { name: string; key: string }
  promptTemplate?: { dataSources?: { name: string; alias?: string }[] }
  tools?: ToolBinding[]
  skills?: { name: string; source: ArtifactSource }[]
  plugins?: { source: ArtifactSource; skills?: string[] }[]
  [k: string]: unknown
}

export interface AgentSpec {
  template: { inline?: AgentTemplateSpec; ref?: { name: string } }
  harnessRef?: { name: string }
  egressPolicyRefs?: { name: string }[]
  workspace?: { repositories?: { url?: string; [k: string]: unknown }[] }
  [k: string]: unknown
}

export type AgentCR = CR<AgentSpec, { conditions?: Condition[]; latestSuccessfulRevision?: string | number; warnings?: string[] }>
export type AgentTemplateCR = CR<AgentTemplateSpec>

export interface ValueRef {
  name: string
  value?: string
  valueFrom?: { type: 'Secret' | 'ConfigMap' | string; name: string; key: string }
}

export interface RemoteMCPServerSpec {
  description: string
  url: string
  protocol?: 'STREAMABLE_HTTP' | 'SSE'
  headersFrom?: ValueRef[]
  timeout?: string
  [k: string]: unknown
}
export type RemoteMCPServerCR = CR<RemoteMCPServerSpec>

/** Exactly one of `secretKeyRef`, `actorJwt` or `credentialProvider`. */
export interface EgressRule {
  header: string
  prefix?: string
  secretKeyRef?: { name: string; key: string }
  actorJwt?: { audiences: string[]; expirationSeconds?: number }
  /** One credential of an external provider; the policy's namespace always precedes `path`. */
  credentialProvider?: { name: string; path: string }
}

export interface EgressDestination {
  origin: string
  rules?: EgressRule[]
  /** Deprecated single-rule form; shown as the first rule and written back as rules. */
  authentication?: EgressRule
}

export type EgressPolicyCR = CR<{ destinations: EgressDestination[] }>

/** The CR inside a StructuredObject. */
export function unwrap<T>(o: StructuredObject | undefined): T | undefined {
  return o?.value as T | undefined
}

/** A CR as a StructuredObject, for Create/Update calls. */
export function wrap(kind: string, obj: object): StructuredObject {
  return create(StructuredObjectSchema, { apiVersion: API_VERSION, kind, value: obj as JsonObject })
}

export const condition = (cr: { status?: { conditions?: Condition[] } } | undefined, type: string) =>
  cr?.status?.conditions?.find((c) => c.type === type)

export const isReady = (a: AgentCR | undefined) => condition(a, 'Ready')?.status === 'True'

export const tsDate = (t: Timestamp | undefined) => (t ? timestampDate(t) : undefined)

/** "3m ago", "in 2h", or a date for anything further than a week. */
export function relTime(d: Date | undefined, now = Date.now()): string {
  if (!d) return ''
  const s = Math.round((d.getTime() - now) / 1000)
  const a = Math.abs(s)
  const fmt = (n: number, u: string) => (s < 0 ? `${n}${u} ago` : `in ${n}${u}`)
  // A few seconds ahead is clock skew between the controller and the phone, not the future.
  if (a < 45) return s <= 5 ? 'just now' : 'in a moment'
  if (a < 3600) return fmt(Math.round(a / 60), 'm')
  if (a < 86400) return fmt(Math.round(a / 3600), 'h')
  if (a < 7 * 86400) return fmt(Math.round(a / 86400), 'd')
  return d.toLocaleDateString()
}

/** "namespace/name". */
export const refKey = (r: { namespace?: string; name?: string } | undefined) => (r ? `${r.namespace ?? ''}/${r.name ?? ''}` : '')

export const newRequestId = () => crypto.randomUUID()
