// A new agent template. Once it is made, a dialog offers to create an agent from it.
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { errorText, useAppNamespace } from '../../api'
import { Choice, ChoiceDialog } from '../../components/ChoiceDialog'
import { TopBar, useShell } from '../../components/Layout'
import { useWrite } from '../../hooks'
import { Problem } from '../tools/ServerNewPage'
import { TemplateFields } from './TemplateFields'
import { createTemplate, emptyTemplate, firstModel, nameProblem, templateProblems, templateSpec, useModelConfigs } from './create'

export function TemplateNewPage() {
  const navigate = useNavigate()
  const { toast } = useShell()
  const ns = useAppNamespace()
  const models = useModelConfigs()
  const [name, setName] = useState('')
  const [draft, setDraft] = useState(emptyTemplate)
  const [tried, setTried] = useState(false)
  const [created, setCreated] = useState<string>()
  const model = draft.model || firstModel(models.data)
  const problems = templateProblems(draft, model)
  const badName = nameProblem(name)
  if (badName) problems.name = badName
  const shown = tried ? problems : {}
  const create = useWrite(() => createTemplate(ns, name.trim(), templateSpec(draft, model)))

  return (
    <>
      <TopBar back="/chats" backLabel="Chats" />
      <section className="hero"><h1 className="title">New agent template</h1><p className="lede">in {ns}</p></section>
      <form className="section stack" noValidate onSubmit={(e) => {
        e.preventDefault()
        setTried(true)
        const n = Object.keys(problems).length
        if (n) return toast(`Fix ${n} problem${n === 1 ? '' : 's'} first`)
        create.mutate(undefined, {
          onSuccess: () => setCreated(name.trim()),
          onError: (err) => toast(errorText(err)),
        })
      }}>
        <div className="field">
          <label htmlFor="tpl-name">Name</label>
          <input id="tpl-name" className="input mono" autoCapitalize="none" spellCheck={false} maxLength={63} placeholder="researcher"
            value={name} onChange={(e) => setName(e.target.value.toLowerCase())} />
          <Problem text={shown.name} />
        </div>
        <TemplateFields namespace={ns} draft={draft} setDraft={setDraft} problems={shown} />
        <button type="submit" className="btn btn-ink btn-block" disabled={create.isPending || !!created}>Create agent template</button>
      </form>
      <ChoiceDialog open={!!created} title={`${created ?? ''} is ready`} onClose={() => created && navigate(`/tools/templates/${ns}/${created}`, { replace: true })}>
        <Choice title="Create an agent" hint="from this template, now" onClick={() => navigate(`/chats/new-agent?template=${created}`, { replace: true })} />
        <Choice title="Not now" hint="see the template" onClick={() => navigate(`/tools/templates/${ns}/${created}`, { replace: true })} />
      </ChoiceDialog>
    </>
  )
}
