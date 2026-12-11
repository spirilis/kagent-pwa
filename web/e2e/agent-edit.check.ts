// Editing agents and templates: what kagent holds, loaded into the form and laid back over it, must come back
// unchanged, and what the form doesn't show must survive an edit. npm run agents:check (also part of `make test`).
import { draftFromSpec, overlayAgentSpec, overlayTemplateSpec, templateProblems } from '../src/pages/agents/create'
import type { AgentSpec, AgentTemplateSpec } from '../src/kagentApi'

let fails = 0
const ok = (c: boolean, what: string) => { console.log(`${c ? 'PASS' : 'FAIL'} ${what}`); if (!c) fails++ }
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) =>
  x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x)
const same = (a: unknown, b: unknown) => canon(a) === canon(b)
const fresh = <T>(x: T): T => JSON.parse(JSON.stringify(x)) // a save works on a newly fetched copy

const full: AgentTemplateSpec = {
  description: 'Reads the news ',
  modelConfig: { name: 'claude', namespace: 'models', kind: 'ModelConfig' },
  systemPrompt: 'You are a reader.\n',
  outputSchema: { type: 'object', properties: { a: { type: 'string' } } },
  outputSchemaStrict: true,
  promptTemplate: { dataSources: [{ name: 'cm', alias: 'x' }] },
  futureField: { kept: true },
  tools: [{ mcp: { server: { kind: 'RemoteMCPServer', name: 'news' }, tools: ['read'], requireApproval: true } }],
  skills: [
    { name: 'a', source: { git: { url: 'https://github.com/x/y', commit: 'a'.repeat(40) }, path: 'skills/a' } },
    { name: 'b', source: { oci: 'r.example/s@sha256:' + 'b'.repeat(64) } },
    // Not an archive key, and a field the form doesn't model: kagent accepted it, so it must be kept as is.
    { name: 'c', source: { bucket: { s3: { endpoint: 'https://s3', bucket: 'bk', key: 'plain', versionId: 'v1', region: 'r', extra: 1 } as never } } },
  ],
  plugins: [{ source: { git: { url: 'https://github.com/x/p', commit: 'c'.repeat(40) } }, skills: ['pdf', 'xlsx'] }],
}

// Loaded and saved untouched: byte for byte the same, trailing spaces and the model's namespace included.
{
  const d = draftFromSpec(full)
  ok(same(overlayTemplateSpec(fresh(full), d, d, d.model), full), 'an untouched template comes back unchanged')
  ok(Object.keys(templateProblems(d, d.model)).length === 0, 'loaded rows kagent accepted are not refused by the form')
}

// Edits: the description emptied, the prompt changed, a skill removed, another edited, a model changed.
{
  const loaded = draftFromSpec(full)
  const d = { ...loaded, description: '  ', systemPrompt: ' New prompt ', skills: loaded.skills.filter((s) => s.name !== 'b') }
  d.skills = d.skills.map((s) => (s.name === 'a' ? { ...s, source: { ...s.source, path: 'skills/a2' } } : s))
  const out = overlayTemplateSpec(fresh(full), loaded, d, 'other')
  ok(!('description' in out), 'an emptied description is removed')
  ok(out.systemPrompt === 'New prompt', 'a changed prompt is trimmed and saved')
  ok(same(out.modelConfig, { name: 'other' }), 'another model replaces the reference whole')
  ok(same(out.skills, [{ name: 'a', source: { git: { url: 'https://github.com/x/y', commit: 'a'.repeat(40) }, path: 'skills/a2' } }, full.skills![2]]),
    'an edited skill is rebuilt, a removed one dropped, an untouched one kept with its unknown field')
  ok(same(out.outputSchema, full.outputSchema) && out.outputSchemaStrict === true && same(out.promptTemplate, full.promptTemplate) && same(out.futureField, full.futureField),
    'output schema, prompt template and unknown fields survive an edit')
  ok(same(out.tools, full.tools) && same(out.plugins, full.plugins), 'untouched tools and plugins are kept')
  const none = overlayTemplateSpec(fresh(full), loaded, { ...loaded, skills: [], plugins: [], tools: [] }, 'claude')
  ok(!('skills' in none) && !('plugins' in none) && !('tools' in none), 'emptied lists are removed')
  ok(same(none.modelConfig, full.modelConfig), 'the same model name keeps its namespace and kind')
}

// A prompt kept in a ConfigMap.
{
  const cm: AgentTemplateSpec = { modelConfig: { name: 'm' }, systemPromptFrom: { name: 'prompts', key: 'reader' } }
  const d = draftFromSpec(cm)
  ok(d.promptFrom?.name === 'prompts' && same(overlayTemplateSpec(fresh(cm), d, d, 'm'), cm), 'a ConfigMap prompt loads and comes back unchanged')
  const out = overlayTemplateSpec(fresh(cm), d, { ...d, promptFrom: undefined, systemPrompt: 'Here' }, 'm')
  ok(!('systemPromptFrom' in out) && out.systemPrompt === 'Here', 'writing the prompt here replaces the ConfigMap reference')
  const blank = overlayTemplateSpec(fresh(cm), d, { ...d, promptFrom: undefined }, 'm')
  ok(!('systemPromptFrom' in blank) && !('systemPrompt' in blank), 'dropping the ConfigMap and writing nothing leaves no prompt')
}

// Agents.
{
  const agent: AgentSpec = { template: { ref: { name: 't' } }, harnessRef: { name: 'h' }, egressPolicyRefs: [{ name: 'p' }], workspace: { repositories: [{ url: 'https://g' }] } }
  ok(same(overlayAgentSpec(fresh(agent), { ref: 't' }, ['p']), agent), 'an untouched agent comes back unchanged')
  const moved = overlayAgentSpec(fresh(agent), { ref: 'u' }, [])
  ok(same(moved.template, { ref: { name: 'u' } }) && !('egressPolicyRefs' in moved) && same(moved.workspace, agent.workspace) && moved.harnessRef?.name === 'h',
    'another template and no policies; harness and workspace kept')
  // From a template to its own fields: starts as a copy of the template, including what the form doesn't show.
  const d = draftFromSpec(full)
  const own = overlayAgentSpec(fresh(agent), { inline: { base: full, loaded: d, draft: { ...d, description: 'Mine' }, model: d.model } }, ['p', 'q'])
  ok(!own.template.ref && own.template.inline?.description === 'Mine' && same(own.template.inline?.outputSchema, full.outputSchema), 'switching to None copies the template and applies the edit')
  ok(same(own.egressPolicyRefs, [{ name: 'p' }, { name: 'q' }]), 'egress policies are replaced')
  const inl: AgentSpec = { template: { inline: full }, harnessRef: { name: 'h' } }
  const di = draftFromSpec(full)
  ok(same(overlayAgentSpec(fresh(inl), { inline: { base: full, loaded: di, draft: di, model: di.model } }, []), inl), 'an untouched inline agent comes back unchanged')
}

if (fails) {
  console.error(`${fails} failed`)
  process.exit(1)
}
console.log('all passed')
