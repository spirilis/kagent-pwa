// New agents and agent templates: the drafts behind the two forms, kagent's rules for them (the CRDs', so the
// form and the controller agree), and what is sent.
import { useQuery } from '@tanstack/react-query'
import { api, useAppNamespace } from '../../api'
import { AgentTemplateService } from '../../gen/kagent/api/v1/agent_templates_pb'
import { HarnessService } from '../../gen/kagent/api/v1/harnesses_pb'
import { ModelService } from '../../gen/kagent/api/v1/models_pb'
import { API_VERSION, wrap, type AgentSpec, type AgentTemplateCR, type AgentTemplateSpec, type ArtifactSource, type ToolBinding } from '../../kagentApi'
import { rpc } from '../../rpc'
import { newPolicyRequest, type PolicyDraft } from '../egress/egress'
import { labelProblem } from '../tools/tools'

// ---------- what there is to choose from ----------

export function useModelConfigs() {
  const ns = useAppNamespace()
  return useQuery({
    queryKey: ['modelConfigs'],
    queryFn: async () => (await rpc(ModelService).listModelConfigs({})).modelConfigs,
    select: (all) => all.filter((m) => m.ref?.namespace === ns).map((m) => m.ref!.name).sort(),
  })
}

export function useHarnesses() {
  const ns = useAppNamespace()
  return useQuery({
    queryKey: ['harnesses', ns],
    queryFn: async () => (await rpc(HarnessService).listHarnesses({ namespace: ns })).harnesses,
    select: (all) => all.filter((h) => h.ref?.namespace === ns).map((h) => h.ref!.name).sort(),
  })
}

/** The model a new template starts on: kagent's default one, else the first. */
export const firstModel = (models: string[] | undefined) =>
  models?.includes('default-model-config') ? 'default-model-config' : models?.[0] ?? ''

// ---------- drafts ----------

/** Where a skill or plugin comes from; only the fields of its `kind` are used. */
export interface SourceDraft {
  kind: 'git' | 'oci' | 's3'
  url: string
  commit: string
  image: string
  endpoint: string
  bucket: string
  key: string
  versionId: string
  region: string
  path: string
}

export interface SkillDraft {
  id: number
  name: string
  source: SourceDraft
}

export interface PluginDraft {
  id: number
  source: SourceDraft
  /** The skills to turn on, comma or space separated. */
  skills: string
}

export interface TemplateDraft {
  description: string
  /** Empty until the user picks one: the form then shows firstModel(). */
  model: string
  systemPrompt: string
  tools: ToolBinding[]
  skills: SkillDraft[]
  plugins: PluginDraft[]
}

let nextId = 1

const emptySource = (): SourceDraft =>
  ({ kind: 'git', url: '', commit: '', image: '', endpoint: '', bucket: '', key: '', versionId: '', region: '', path: '' })
export const emptySkill = (): SkillDraft => ({ id: nextId++, name: '', source: emptySource() })
export const emptyPlugin = (): PluginDraft => ({ id: nextId++, source: emptySource(), skills: '' })
export const emptyTemplate = (): TemplateDraft => ({ description: '', model: '', systemPrompt: '', tools: [], skills: [], plugins: [] })

const words = (s: string) => s.split(/[\s,]+/).filter(Boolean)

// ---------- validation ----------

export const MAX = { skills: 50, plugins: 20, pluginSkills: 50, egressPolicies: 16, path: 1024 }
const OCI = /^[a-z0-9][^\s@]*@sha256:[0-9a-f]{64}$/
const COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})$/
const HTTP = /^https?:\/\/[^\s/]+/

function sourceProblem(s: SourceDraft): string | undefined {
  const path = s.path.trim()
  if (s.kind === 'git') {
    if (!HTTP.test(s.url.trim())) return 'Enter the repository URL, like https://github.com/me/skills.'
    if (!COMMIT.test(s.commit.trim().toLowerCase())) return 'Enter the full commit ID: 40 (or 64) hex digits, not a branch or a short one.'
  } else if (s.kind === 'oci') {
    if (!OCI.test(s.image.trim())) return 'Enter the image with its digest, like registry.example.com/skills@sha256:…'
  } else {
    if (!HTTP.test(s.endpoint.trim())) return 'Enter the S3 endpoint, like https://s3.amazonaws.com.'
    if (!s.bucket.trim()) return 'Enter the bucket.'
    // kagent fetches a pinned S3 object only when it is an archive.
    if (!/\.(zip|tgz|tar\.gz)$/i.test(s.key.trim())) return 'Enter the object key of an archive: .zip, .tgz or .tar.gz.'
    if (!s.versionId.trim()) return 'Enter the object’s version ID.'
  }
  if (path.length > MAX.path || path.startsWith('/') || path.split('/').includes('..')) return 'The folder must be a path inside the source, without “..”.'
  return undefined
}

const badSkillName = (n: string) => n === '.' || n === '..' || /[/\\\s]/.test(n)

/** Every reason the template would be refused, by field ("skill-<id>", "plugin-<id>" for a row). */
export function templateProblems(d: TemplateDraft, model: string): Record<string, string> {
  const p: Record<string, string> = {}
  if (!model) p.model = 'Choose a model.'
  if (d.skills.length > MAX.skills) p.skills = `Use at most ${MAX.skills} skills.`
  if (d.plugins.length > MAX.plugins) p.plugins = `Use at most ${MAX.plugins} plugins.`
  // A skill's name is unique across the skills and every plugin's selection.
  const seen = new Set<string>()
  const repeated = (n: string) => seen.has(n) || !seen.add(n)
  for (const s of d.skills) {
    const n = s.name.trim()
    const why = !n ? 'Enter the skill’s name.'
      : badSkillName(n) ? 'The skill’s name can’t have spaces or slashes.'
      : repeated(n) ? `${n} is listed twice.`
      : sourceProblem(s.source)
    if (why) p[`skill-${s.id}`] = why
  }
  for (const g of d.plugins) {
    const names = words(g.skills)
    const bad = names.find(badSkillName)
    const twice = names.filter(repeated)[0]
    const why = sourceProblem(g.source)
      ?? (!names.length ? 'Name at least one of its skills: a plugin turns none on by itself.'
        : names.length > MAX.pluginSkills ? `Use at most ${MAX.pluginSkills} skills of one plugin.`
        : bad ? `${bad} is not a skill’s name.`
        : twice ? `${twice} is listed twice.` : undefined)
    if (why) p[`plugin-${g.id}`] = why
  }
  return p
}

// ---------- what is sent ----------

function source(s: SourceDraft): ArtifactSource {
  const path = s.path.trim()
  const at: ArtifactSource = s.kind === 'git' ? { git: { url: s.url.trim(), commit: s.commit.trim().toLowerCase() } }
    : s.kind === 'oci' ? { oci: s.image.trim() }
    : { bucket: { s3: {
        endpoint: s.endpoint.trim(), bucket: s.bucket.trim(), key: s.key.trim(), versionId: s.versionId.trim(),
        ...(s.region.trim() ? { region: s.region.trim() } : {}),
      } } }
  return path ? { ...at, path } : at
}

export function templateSpec(d: TemplateDraft, model: string): AgentTemplateSpec {
  return {
    modelConfig: { name: model },
    ...(d.description.trim() ? { description: d.description.trim() } : {}),
    ...(d.systemPrompt.trim() ? { systemPrompt: d.systemPrompt.trim() } : {}),
    ...(d.tools.length ? { tools: d.tools } : {}),
    ...(d.skills.length ? { skills: d.skills.map((s) => ({ name: s.name.trim(), source: source(s.source) })) } : {}),
    ...(d.plugins.length ? { plugins: d.plugins.map((g) => ({ source: source(g.source), skills: words(g.skills) })) } : {}),
  }
}

export const nameProblem = (name: string) => labelProblem(name.trim(), 'name')

export async function createTemplate(namespace: string, name: string, spec: AgentTemplateSpec) {
  const cr: AgentTemplateCR = { apiVersion: API_VERSION, kind: 'AgentTemplate', metadata: { name, namespace }, spec }
  await rpc(AgentTemplateService).createAgentTemplate({ ref: { namespace, name }, resource: wrap('AgentTemplate', JSON.parse(JSON.stringify(cr))) })
}

/** Creates the agent, with a new egress policy when there is one (the server makes both, or neither). */
export const createAgent = (name: string, spec: AgentSpec, policy?: PolicyDraft) =>
  api.createAgent({ name, spec, ...(policy ? { egressPolicy: newPolicyRequest(policy) } : {}) })

export const deleteTemplate = (namespace: string, name: string) =>
  rpc(AgentTemplateService).deleteAgentTemplate({ ref: { namespace, name } })
