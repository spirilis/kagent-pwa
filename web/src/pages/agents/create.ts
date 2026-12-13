// New agents and agent templates: the drafts behind the two forms, kagent's rules for them (the CRDs', so the
// form and the controller agree), and what is sent.
import { useQuery } from '@tanstack/react-query'
import { api, useAppNamespace } from '../../api'
import { AgentTemplateService } from '../../gen/kagent/api/v1/agent_templates_pb'
import { HarnessService } from '../../gen/kagent/api/v1/harnesses_pb'
import { ModelService } from '../../gen/kagent/api/v1/models_pb'
import { API_VERSION, wrap, type AgentSpec, type AgentTemplateCR, type AgentTemplateSpec, type ArtifactSource, type ToolBinding } from '../../kagentApi'
import { rpc } from '../../rpc'
import { isEgressPolicyRef, newPolicyRequest, type PolicyDraft } from '../egress/egress'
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
  /** A row loaded from kagent: what it was, and its fields then. Saved as it was while they are unchanged. */
  loaded?: { entry: { name: string; source: ArtifactSource }; key: string }
}

export interface PluginDraft {
  id: number
  source: SourceDraft
  /** The skills to turn on, comma or space separated. */
  skills: string
  loaded?: { entry: { source: ArtifactSource; skills?: string[] }; key: string }
}

export interface TemplateDraft {
  description: string
  /** Empty until the user picks one: the form then shows firstModel(). */
  model: string
  systemPrompt: string
  /** The prompt is in a ConfigMap (kagent allows that or systemPrompt, not both); kept until the user writes one here. */
  promptFrom?: { name: string; key: string }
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
    // A row kagent already holds, unchanged, is not checked again (only for repeats).
    const why = unchangedSkill(s) ? (repeated(n) ? `${n} is listed twice.` : undefined)
      : !n ? 'Enter the skill’s name.'
      : badSkillName(n) ? 'The skill’s name can’t have spaces or slashes.'
      : repeated(n) ? `${n} is listed twice.`
      : sourceProblem(s.source)
    if (why) p[`skill-${s.id}`] = why
  }
  for (const g of d.plugins) {
    const names = words(g.skills)
    const bad = names.find(badSkillName)
    const twice = names.filter(repeated)[0]
    const why = unchangedPlugin(g) ? (twice ? `${twice} is listed twice.` : undefined) : sourceProblem(g.source)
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

// ---------- editing: what kagent holds, as a draft, and the draft laid back over it ----------

function sourceDraft(a: ArtifactSource): SourceDraft {
  const s = emptySource()
  s.path = a.path ?? ''
  if (a.git) Object.assign(s, { kind: 'git', url: a.git.url ?? '', commit: a.git.commit ?? '' })
  else if (a.oci) Object.assign(s, { kind: 'oci', image: a.oci })
  else if (a.bucket?.s3) {
    const b = a.bucket.s3
    Object.assign(s, { kind: 's3', endpoint: b.endpoint ?? '', bucket: b.bucket ?? '', key: b.key ?? '', versionId: b.versionId ?? '', region: b.region ?? '' })
  }
  return s
}

const skillKey = (s: SkillDraft) => JSON.stringify([s.name, s.source])
const pluginKey = (p: PluginDraft) => JSON.stringify([p.skills, p.source])
const unchangedSkill = (s: SkillDraft) => !!s.loaded && s.loaded.key === skillKey(s)
const unchangedPlugin = (p: PluginDraft) => !!p.loaded && p.loaded.key === pluginKey(p)

/** A template spec (an AgentTemplate's, or an agent's inline one) as the form's draft. */
export function draftFromSpec(spec: AgentTemplateSpec): TemplateDraft {
  const skills = (spec.skills ?? []).map((entry): SkillDraft => {
    const row: SkillDraft = { id: nextId++, name: entry.name ?? '', source: sourceDraft(entry.source ?? {}) }
    return { ...row, loaded: { entry, key: skillKey(row) } }
  })
  const plugins = (spec.plugins ?? []).map((entry): PluginDraft => {
    const row: PluginDraft = { id: nextId++, source: sourceDraft(entry.source ?? {}), skills: (entry.skills ?? []).join(', ') }
    return { ...row, loaded: { entry, key: pluginKey(row) } }
  })
  return {
    description: spec.description ?? '',
    model: spec.modelConfig?.name ?? '',
    systemPrompt: spec.systemPrompt ?? '',
    ...(spec.systemPromptFrom ? { promptFrom: spec.systemPromptFrom } : {}),
    tools: spec.tools ?? [],
    skills,
    plugins,
  }
}

/**
 * The form's fields laid over the spec kagent holds (`old`), which kagent's Update otherwise replaces whole. What
 * the form does not show (output schema, prompt template, unknown fields, the model's namespace) is kept, and so
 * is any field, row or text the user left as it was loaded, byte for byte. A field emptied in the form is removed.
 */
export function overlayTemplateSpec(old: AgentTemplateSpec, loaded: TemplateDraft, d: TemplateDraft, model: string): AgentTemplateSpec {
  const next: AgentTemplateSpec = { ...old }
  const put = <K extends keyof AgentTemplateSpec>(k: K, v: AgentTemplateSpec[K] | undefined) => {
    if (v === undefined) delete next[k]
    else next[k] = v
  }
  if (model) put('modelConfig', old.modelConfig?.name === model ? old.modelConfig : { name: model })
  if (d.description !== loaded.description) put('description', d.description.trim() || undefined)
  if (d.promptFrom) {
    put('systemPromptFrom', d.promptFrom)
    put('systemPrompt', undefined)
  } else {
    put('systemPromptFrom', undefined)
    if (d.systemPrompt !== loaded.systemPrompt || loaded.promptFrom) put('systemPrompt', d.systemPrompt.trim() || undefined)
  }
  if (d.tools !== loaded.tools) put('tools', d.tools.length ? d.tools : undefined)
  const skills = d.skills.map((s) => (unchangedSkill(s) ? s.loaded!.entry : { name: s.name.trim(), source: source(s.source) }))
  const plugins = d.plugins.map((g) => (unchangedPlugin(g) ? g.loaded!.entry : { source: source(g.source), skills: words(g.skills) }))
  const same = (a: unknown[], b: unknown[] | undefined) => a.length === (b ?? []).length && a.every((x, i) => x === b![i])
  if (!same(skills, old.skills)) put('skills', skills.length ? skills : undefined)
  if (!same(plugins, old.plugins)) put('plugins', plugins.length ? plugins : undefined)
  return next
}

/** What the agent form chose: a template by name, or its own fields laid over `base` (its inline spec, or a copy of the template it used). */
export type AgentTemplateChoice = { ref: string } | { inline: { base: AgentTemplateSpec; loaded: TemplateDraft; draft: TemplateDraft; model: string } }

/** The agent form laid over the agent's spec: harness, workspace and unknown fields are kept. */
export function overlayAgentSpec(old: AgentSpec, choice: AgentTemplateChoice, uses: string[]): AgentSpec {
  const next: AgentSpec = { ...old }
  if ('ref' in choice) {
    if (old.template.ref?.name !== choice.ref || old.template.inline) next.template = { ref: { name: choice.ref } }
  } else {
    const c = choice.inline
    next.template = { inline: overlayTemplateSpec(old.template.inline ?? c.base, c.loaded, c.draft, c.model) }
  }
  // `uses` are the EgressPolicy references only. A reference to another kind is not the form's to change, and
  // one that stays is written back as it was, so an explicit group and kind survive.
  const refs = old.egressPolicyRefs ?? []
  const had = refs.filter(isEgressPolicyRef)
  if (had.length !== uses.length || had.some((r, i) => r.name !== uses[i])) {
    const nextRefs = [...refs.filter((r) => !isEgressPolicyRef(r)), ...uses.map((name) => had.find((r) => r.name === name) ?? { name })]
    if (nextRefs.length) next.egressPolicyRefs = nextRefs
    else delete next.egressPolicyRefs
  }
  return next
}

/** Thrown by a save when the object changed after the form loaded it. */
export const changedMeanwhile = (what: string) =>
  new Error(`This ${what} changed since you opened it. Reload to see the changes.`)

export const nameProblem = (name: string) => labelProblem(name.trim(), 'name')

export async function createTemplate(namespace: string, name: string, spec: AgentTemplateSpec) {
  const cr: AgentTemplateCR = { apiVersion: API_VERSION, kind: 'AgentTemplate', metadata: { name, namespace }, spec }
  await rpc(AgentTemplateService).createAgentTemplate({ ref: { namespace, name }, resource: wrap('AgentTemplate', JSON.parse(JSON.stringify(cr))) })
}

/** Creates the agent, with a new egress policy when there is one (the server makes both, or neither). */
export const createAgent = (name: string, spec: AgentSpec, policy?: PolicyDraft) =>
  api.createAgent({ name, spec, ...(policy ? { egressPolicy: newPolicyRequest(policy) } : {}) })

