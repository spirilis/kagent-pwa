// Read-only: every Agent and AgentTemplate in a `kubectl get -o json` list, loaded into the edit form and saved
// untouched, must come back byte for byte, and the form must not refuse it as loaded. npx tsx e2e/roundtrip-live.check.ts <file.json>
import { readFileSync } from 'node:fs'
import { draftFromSpec, overlayAgentSpec, overlayTemplateSpec, templateProblems } from '../src/pages/agents/create'
import type { AgentSpec, AgentTemplateSpec } from '../src/kagentApi'
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) =>
  x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x)
const items = JSON.parse(readFileSync(process.argv[2], 'utf8')).items as { kind: string; metadata: { namespace: string; name: string }; spec: unknown }[]
let bad = 0
for (const o of items) {
  const copy = JSON.parse(JSON.stringify(o.spec))
  let out: unknown
  if (o.kind === 'AgentTemplate') {
    const s = o.spec as AgentTemplateSpec, d = draftFromSpec(s)
    out = overlayTemplateSpec(copy, d, d, d.model)
    const p = templateProblems(d, d.model)
    if (Object.keys(p).length) { bad++; console.log(`REFUSED ${o.metadata.name}: ${JSON.stringify(p)}`) }
  } else {
    const s = o.spec as AgentSpec
    if (s.template.inline) {
      const d = draftFromSpec(s.template.inline)
      const p = templateProblems(d, d.model)
      if (Object.keys(p).length) { bad++; console.log(`REFUSED ${o.metadata.name}: ${JSON.stringify(p)}`) }
      out = overlayAgentSpec(copy, { inline: { base: s.template.inline, loaded: d, draft: d, model: d.model } }, (s.egressPolicyRefs ?? []).map((r) => r.name))
    } else out = overlayAgentSpec(copy, { ref: s.template.ref!.name }, (s.egressPolicyRefs ?? []).map((r) => r.name))
  }
  const same = canon(out) === canon(o.spec)
  if (!same) bad++
  console.log(`${same ? 'same   ' : 'CHANGED'} ${o.kind} ${o.metadata.namespace}/${o.metadata.name}`)
}
if (bad) process.exit(1)
