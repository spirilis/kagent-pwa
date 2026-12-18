// A new agent template (once it is made, a dialog offers to create an agent from it, or shows its page), or an existing one edited:
// the same fields, laid over the template kagent holds so that what the form doesn't show is kept.
import { useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { errorText, useAppNamespace } from '../../api'
import { Choice, ChoiceDialog } from '../../components/ChoiceDialog'
import { TopBar, useShell } from '../../components/Layout'
import { useWrite } from '../../hooks'
import type { AgentTemplateCR } from '../../kagentApi'
import { useAgents } from '../chats/AgentsPage'
import { Problem } from '../tools/ServerNewPage'
import { updateTemplateWith, usesTemplate, useTemplate } from '../tools/tools'
import { Loading, useGoBack } from './AgentNewPage'
import { TemplateFields } from './TemplateFields'
import { TEMPLATES } from './TemplatesPage'
import {
  changedMeanwhile, createTemplate, draftFromSpec, emptyTemplate, firstModel, nameProblem, overlayTemplateSpec,
  templateProblems, templateSpec, useModelConfigs,
} from './create'

/** `back`: the list it was opened from (Chats' + New, or Agent templates). */
export function TemplateNewPage({ back }: { back: string }) {
  return <TemplateForm back={back} />
}

/** `home`: where the template's own page is, under Agent templates or under Tools. */
export function TemplateEditPage({ home }: { home: string }) {
  const { ns = '', name = '' } = useParams()
  // The form keeps what it first loaded; a save checks that it is still current. So it starts from a copy read now.
  const t = useTemplate(ns, name, true, true)
  const page = `${home}/${ns}/${name}`
  if (!t.data || !t.isFetchedAfterMount) return <Loading back={page} title={`Edit ${name}`} error={t.error} />
  return <TemplateForm existing={t.data} back={page} />
}

function TemplateForm({ existing, back }: { existing?: AgentTemplateCR; back: string }) {
  const navigate = useNavigate()
  const { toast } = useShell()
  const appNs = useAppNamespace()
  const ns = existing?.metadata.namespace ?? appNs
  const models = useModelConfigs()
  const agents = useAgents()
  const [loaded] = useState(() => existing && { generation: existing.metadata.generation, draft: draftFromSpec(existing.spec) })
  const [name, setName] = useState(existing?.metadata.name ?? '')
  const [draft, setDraft] = useState(() => loaded?.draft ?? emptyTemplate())
  const [tried, setTried] = useState(false)
  const [created, setCreated] = useState<string>()
  const model = draft.model || firstModel(models.data)
  const problems = templateProblems(draft, model)
  const badName = existing ? undefined : nameProblem(name)
  if (badName) problems.name = badName
  const shown = tried ? problems : {}
  const create = useWrite(() => createTemplate(ns, name.trim(), templateSpec(draft, model)))
  const save = useWrite(() => updateTemplateWith(ns, name, (cur) => {
    if (!loaded || cur.metadata.generation !== loaded.generation) throw changedMeanwhile('template')
    return { ...cur, spec: overlayTemplateSpec(cur.spec, loaded.draft, draft, model) }
  }))
  const goBack = useGoBack(back)
  const made = `${TEMPLATES}/${ns}/${created}`
  const used = existing ? (agents.data ?? []).filter((a) => usesTemplate(a, { namespace: ns, name })).length : 0

  return (
    <>
      <TopBar back={back} backLabel={existing ? name : back === TEMPLATES ? 'Agent templates' : 'Chats'} />
      <section className="hero">
        <h1 className="title">{existing ? `Edit ${name}` : 'New agent template'}</h1>
        <p className="lede">{existing ? `Agent template in ${ns}` : `in ${ns}`}</p>
      </section>
      <form className="section stack" noValidate onSubmit={(e) => {
        e.preventDefault()
        setTried(true)
        const n = Object.keys(problems).length
        if (n) return toast(`Fix ${n} problem${n === 1 ? '' : 's'} first`)
        if (existing) {
          return save.mutate(undefined, {
            onSuccess: () => {
              toast('Template saved')
              goBack()
            },
            onError: (err) => toast(errorText(err)),
          })
        }
        create.mutate(undefined, {
          onSuccess: () => setCreated(name.trim()),
          onError: (err) => toast(errorText(err)),
        })
      }}>
        {!existing && (
          <div className="field">
            <label htmlFor="tpl-name">Name</label>
            <input id="tpl-name" className="input mono" autoCapitalize="none" spellCheck={false} maxLength={63} placeholder="researcher"
              value={name} onChange={(e) => setName(e.target.value.toLowerCase())} />
            <Problem text={shown.name} />
          </div>
        )}
        <TemplateFields namespace={ns} draft={draft} setDraft={setDraft} problems={shown} />
        {used > 0 && <p className="hint">Used by {used} agent{used === 1 ? '' : 's'}: changes apply to {used === 1 ? 'it' : 'all of them'}.</p>}
        <button type="submit" className="btn btn-ink btn-block" disabled={create.isPending || save.isPending || !!created}>
          {existing ? 'Save changes' : 'Create agent template'}
        </button>
      </form>
      <ChoiceDialog open={!!created} title={`${created ?? ''} is ready`} onClose={() => created && navigate(made, { replace: true })}>
        <Choice title="Create an agent" hint="from this template, now" onClick={() => navigate(`/chats/new-agent?template=${created}`, { replace: true })} />
        <Choice title="Not now" hint="see the template" onClick={() => navigate(made, { replace: true })} />
      </ChoiceDialog>
    </>
  )
}
