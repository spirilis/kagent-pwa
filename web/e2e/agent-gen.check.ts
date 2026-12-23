// Pure checks for the AI agent generator's draft mapping, secret redaction/preservation, payload builder,
// and validation. Run with `npm --prefix web run agent-gen:check` (included in `make test`).
import assert from 'node:assert/strict'
import type { AgentDraft } from '../src/api'
import {
  buildCreatePayload,
  buildPreviewJson,
  draftToEditorState,
  editorStateToDraft,
  generatorProblems,
  mergePreservedSecrets,
} from '../src/pages/agents/generate'

const baseDraft: AgentDraft = {
  summary: 'Docs + Grafana assistant',
  name: 'docs-ops',
  description: 'Helps with docs and metrics',
  harness: 'k8s-agent',
  modelConfig: 'default-model-config',
  systemPrompt: 'You help with docs and Grafana.',
  mcpBindings: [
    { server: 'grafana-mcp', tools: ['grafana_query'], requireApproval: false },
    { server: 'docs-mcp', requireApproval: true },
  ],
  newMcpServers: [
    {
      name: 'docs-mcp',
      description: 'Docs MCP server',
      url: 'https://mcp.docs.example.com/mcp',
      protocol: 'STREAMABLE_HTTP',
      headers: [
        { name: 'Authorization', value: '', secret: true },
        { name: 'X-Tenant', value: 'acme', secret: false },
      ],
    },
  ],
  existingEgressPolicies: ['internal-tools'],
  newEgressPolicy: {
    name: '',
    destinations: [
      {
        origin: 'https://api.docs.example.com',
        rules: [{ header: 'Authorization', prefix: 'Bearer ', credential: 'manual', note: 'Docs API token' }],
      },
    ],
  },
}

// 1. draftToEditorState splits existing vs new MCP server bindings and keeps notes.
const state = draftToEditorState(baseDraft, ['Enter creds'], 'kagent', true)
assert.equal(state.template.tools.length, 1)
assert.equal(state.template.tools[0].mcp?.server.name, 'grafana-mcp')
assert.equal(state.newServers.length, 1)
assert.equal(state.newServers[0].requireApproval, true)
assert.equal(Object.values(state.ruleNotes)[0], 'Docs API token')

// 2. Typing secret values and converting back for refinement MUST strip every secret.
state.policy.destinations[0].rules[0].value = 'TOP-SECRET-EGRESS'
state.newServers[0].draft.headers[0].value = 'TOP-SECRET-MCP'

const forRefine = editorStateToDraft(state)
const refineJson = JSON.stringify(forRefine)
assert.ok(!refineJson.includes('TOP-SECRET-EGRESS'), 'egress secret leaked into refinement draft')
assert.ok(!refineJson.includes('TOP-SECRET-MCP'), 'MCP secret header leaked into refinement draft')
assert.equal(forRefine.newMcpServers?.[0].headers?.[0].value, '')
assert.equal(forRefine.newMcpServers?.[0].headers?.[1].value, 'acme')

// 3. mergePreservedSecrets restores typed secrets after refinement if matching rules/headers survive.
const refinedDraft: AgentDraft = {
  ...forRefine,
  summary: 'Refined',
  newEgressPolicy: {
    name: '',
    destinations: [
      ...forRefine.newEgressPolicy!.destinations,
      { origin: 'https://status.example.com' },
    ],
  },
}
const refined = mergePreservedSecrets(draftToEditorState(refinedDraft, [], 'kagent', true), state)
assert.equal(refined.policy.destinations[0].rules[0].value, 'TOP-SECRET-EGRESS')
assert.equal(refined.newServers[0].draft.headers[0].value, 'TOP-SECRET-MCP')

// 4. buildCreatePayload combines existing + new MCP bindings, egress policy, and new MCP servers.
const payload = buildCreatePayload(refined, 'default-model-config')
assert.equal(payload.name, 'docs-ops')
assert.equal(payload.spec.template.inline?.tools?.length, 2)
assert.equal(payload.spec.template.inline?.tools?.[1].mcp?.server.name, 'docs-mcp')
assert.equal(payload.spec.template.inline?.tools?.[1].mcp?.requireApproval, true)
assert.equal(payload.egressPolicy?.values['api.docs.example.com.authorization'], 'TOP-SECRET-EGRESS')
assert.equal(payload.mcpServers?.[0].headers?.[0].value, 'TOP-SECRET-MCP')

// 5. buildPreviewJson redacts all secret values.
const preview = buildPreviewJson(refined, 'default-model-config')
assert.ok(!preview.includes('TOP-SECRET-EGRESS'))
assert.ok(!preview.includes('TOP-SECRET-MCP'))
assert.ok(preview.includes('<redacted>'))

// 6. generatorProblems catches collisions and missing fields.
const validProblems = generatorProblems(refined, 'default-model-config', ['grafana-mcp'])
assert.equal(validProblems.count, 0)

const dupProblems = generatorProblems(refined, 'default-model-config', ['grafana-mcp', 'docs-mcp'])
assert.ok(dupProblems.servers[refined.newServers[0].id]?.name?.includes('already exists'))

console.log('agent-gen:check ok')
