// The fields that say what an agent is (an agent template's, and an agent's own when it uses no template): what it
// does first, then its model, prompt and tools, and the skills and plugins few agents have last.
import type { Dispatch, SetStateAction } from 'react'
import { errorText } from '../../api'
import { Cross, Plus } from '../../components/Icons'
import { BindingsEditor } from '../tools/BindingsEditor'
import { Problem } from '../tools/ServerNewPage'
import {
  MAX, emptyPlugin, emptySkill, firstModel, useModelConfigs,
  type PluginDraft, type SkillDraft, type SourceDraft, type TemplateDraft,
} from './create'

export function TemplateFields({ namespace, draft, setDraft, problems }: {
  namespace: string
  draft: TemplateDraft
  setDraft: Dispatch<SetStateAction<TemplateDraft>>
  /** Shown only once saving has been tried. */
  problems: Record<string, string>
}) {
  const models = useModelConfigs()
  const set = (patch: Partial<TemplateDraft>) => setDraft((cur) => ({ ...cur, ...patch }))
  const setSkill = (id: number, patch: Partial<SkillDraft>) =>
    setDraft((cur) => ({ ...cur, skills: cur.skills.map((s) => (s.id === id ? { ...s, ...patch } : s)) }))
  const setPlugin = (id: number, patch: Partial<PluginDraft>) =>
    setDraft((cur) => ({ ...cur, plugins: cur.plugins.map((p) => (p.id === id ? { ...p, ...patch } : p)) }))
  return (
    <>
      <div className="field">
        <label htmlFor="tpl-desc">Description</label>
        <input id="tpl-desc" className="input" placeholder="What it does, in a line" value={draft.description} onChange={(e) => set({ description: e.target.value })} />
      </div>
      {draft.promptFrom ? (
        <div className="field">
          <span className="label">System prompt</span>
          <p className="hint">From the ConfigMap <span className="mono">{draft.promptFrom.name}</span>, key <span className="mono">{draft.promptFrom.key}</span>.</p>
          <button type="button" className="btn" onClick={() => set({ promptFrom: undefined })}>Write it here instead</button>
        </div>
      ) : (
        <div className="field">
          <label htmlFor="tpl-prompt">System prompt</label>
          <textarea id="tpl-prompt" className="input textarea" rows={7} placeholder="You are…" value={draft.systemPrompt} onChange={(e) => set({ systemPrompt: e.target.value })} />
        </div>
      )}
      <div className="field">
        <label htmlFor="tpl-model">Model</label>
        <select id="tpl-model" className="input" value={draft.model || firstModel(models.data)} onChange={(e) => set({ model: e.target.value })}>
          {!models.data?.length && !draft.model && <option value="">{models.isPending ? 'Loading…' : 'No model configs'}</option>}
          {draft.model && !models.data?.includes(draft.model) && <option value={draft.model}>{draft.model}{models.data ? ' (not listed)' : ''}</option>}
          {models.data?.map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
        {models.error && <p className="error">{errorText(models.error)}</p>}
        <Problem text={problems.model} />
      </div>

      <BindingsEditor target={{ namespace, tools: draft.tools, edit: (change) => setDraft((cur) => ({ ...cur, tools: change(cur.tools) })) }} />

      <div className="field">
        <span className="label">Skills</span>
        <button type="button" className="add-row te-add" disabled={draft.skills.length >= MAX.skills} onClick={() => setDraft((cur) => ({ ...cur, skills: [emptySkill(), ...cur.skills] }))}>
          <span className="add-slot"><Plus /></span>Add skill
        </button>
        <Problem text={problems.skills} />
      </div>
      {draft.skills.map((s) => (
        <div key={s.id} className="te-card" role="group" aria-label={`Skill ${s.name || 'new'}`}>
          <div className="te-card-head">
            <div className="field te-grow">
              <label htmlFor={`skill-${s.id}`}>Skill name</label>
              <input id={`skill-${s.id}`} className="input mono" autoCapitalize="none" spellCheck={false} placeholder="release-notes"
                value={s.name} onChange={(e) => setSkill(s.id, { name: e.target.value })} />
            </div>
            <button type="button" className="icon-btn te-remove" aria-label={`Remove skill ${s.name || 'new'}`}
              onClick={() => setDraft((cur) => ({ ...cur, skills: cur.skills.filter((x) => x.id !== s.id) }))}><Cross /></button>
          </div>
          <SourceFields id={`skill-${s.id}`} source={s.source} folder="Folder of the skill (where SKILL.md is)" onChange={(patch) => setSkill(s.id, { source: { ...s.source, ...patch } })} />
          <Problem text={problems[`skill-${s.id}`]} />
        </div>
      ))}

      <div className="field">
        <span className="label">Plugins</span>
        <button type="button" className="add-row te-add" disabled={draft.plugins.length >= MAX.plugins} onClick={() => setDraft((cur) => ({ ...cur, plugins: [emptyPlugin(), ...cur.plugins] }))}>
          <span className="add-slot"><Plus /></span>Add plugin
        </button>
        <Problem text={problems.plugins} />
      </div>
      {draft.plugins.map((p) => (
        <div key={p.id} className="te-card" role="group" aria-label="Plugin">
          <div className="te-card-head">
            <div className="field te-grow">
              <label htmlFor={`plugin-${p.id}`}>Skills to turn on</label>
              <input id={`plugin-${p.id}`} className="input mono" autoCapitalize="none" spellCheck={false} placeholder="pdf, spreadsheets"
                value={p.skills} onChange={(e) => setPlugin(p.id, { skills: e.target.value })} />
            </div>
            <button type="button" className="icon-btn te-remove" aria-label="Remove plugin"
              onClick={() => setDraft((cur) => ({ ...cur, plugins: cur.plugins.filter((x) => x.id !== p.id) }))}><Cross /></button>
          </div>
          <SourceFields id={`plugin-${p.id}`} source={p.source} folder="Folder of the plugin" onChange={(patch) => setPlugin(p.id, { source: { ...p.source, ...patch } })} />
          <Problem text={problems[`plugin-${p.id}`]} />
        </div>
      ))}
    </>
  )
}

const KINDS: { kind: SourceDraft['kind']; label: string }[] = [
  { kind: 'git', label: 'Git' }, { kind: 'oci', label: 'OCI image' }, { kind: 's3', label: 'S3' },
]

/** Where a skill or a plugin is: pinned to one version, as kagent wants it. */
function SourceFields({ id, source, folder, onChange }: { id: string; source: SourceDraft; folder: string; onChange: (patch: Partial<SourceDraft>) => void }) {
  const text = (key: Exclude<keyof SourceDraft, 'kind'>, label: string, placeholder: string, url = false) => (
    <div className="field">
      <label htmlFor={`${id}-${key}`}>{label}</label>
      <input id={`${id}-${key}`} className="input mono" inputMode={url ? 'url' : undefined} autoCapitalize="none" autoCorrect="off" spellCheck={false}
        placeholder={placeholder} value={source[key]} onChange={(e) => onChange({ [key]: e.target.value })} />
    </div>
  )
  return (
    <>
      <div className="chips" role="group" aria-label="Where it is">
        {KINDS.map((k) => (
          <button key={k.kind} type="button" className="chip te-chip" aria-pressed={source.kind === k.kind} onClick={() => onChange({ kind: k.kind })}>{k.label}</button>
        ))}
      </div>
      {source.kind === 'git' && <>
        {text('url', 'Repository', 'https://github.com/me/skills', true)}
        {text('commit', 'Commit (full ID)', '40 hex digits')}
      </>}
      {source.kind === 'oci' && text('image', 'Image and digest', 'registry.example.com/skills@sha256:…', true)}
      {source.kind === 's3' && <>
        {text('endpoint', 'Endpoint', 'https://s3.amazonaws.com', true)}
        {text('bucket', 'Bucket', 'my-bucket')}
        {text('key', 'Object key (.zip, .tgz or .tar.gz)', 'skills.tar.gz')}
        {text('versionId', 'Version ID', 'the object’s version')}
        {text('region', 'Region (optional)', 'us-east-1')}
      </>}
      {text('path', `${folder} (optional)`, 'skills/release-notes')}
    </>
  )
}
