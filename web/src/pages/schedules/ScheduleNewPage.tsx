// A new schedule: which agent, what to say, when. Presets cover the usual cases; cron is there for the rest.
import { useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import { errorText } from '../../api'
import { TopBar, useShell } from '../../components/Layout'
import { useWrite } from '../../hooks'
import { useAgents } from '../chats/AgentsPage'
import { describeCron } from './cron'
import { PRESETS, createSchedule, defaultTimeZone } from './schedules'

export function ScheduleNewPage() {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const { toast } = useShell()
  const agents = useAgents()
  const [agent, setAgent] = useState(params.get('agent') ?? '')
  const [name, setName] = useState('')
  const [prompt, setPrompt] = useState('')
  const [cron, setCron] = useState(PRESETS[1].cron)
  const [tz, setTz] = useState(defaultTimeZone())
  const create = useWrite(() => {
    const [namespace, n] = agent.split('/')
    return createSchedule({ namespace, name: n }, { name: name.trim(), prompt, schedule: cron.trim(), timeZone: tz.trim() })
  })
  const ok = agent && name.trim() && prompt.trim() && cron.trim()
  return (
    <>
      <TopBar back="/schedules" backLabel="Schedules" />
      <section className="hero"><h1 className="title">New schedule</h1></section>
      <form className="section stack" onSubmit={(e) => {
        e.preventDefault()
        create.mutate(undefined, {
          onSuccess: (r) => {
            toast('Schedule created')
            navigate(r ? `/schedules/${r.id}` : '/schedules', { replace: true })
          },
          onError: (err) => toast(errorText(err)),
        })
      }}>
        <div className="field">
          <label htmlFor="agent">Agent</label>
          <select id="agent" className="input" value={agent} onChange={(e) => setAgent(e.target.value)}>
            <option value="">Choose an agent…</option>
            {agents.data?.map((a) => {
              const v = `${a.metadata.namespace}/${a.metadata.name}`
              return <option key={v} value={v}>{a.metadata.name} ({a.metadata.namespace})</option>
            })}
          </select>
        </div>
        <div className="field">
          <label htmlFor="name">Name</label>
          <input id="name" className="input" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="prompt">Prompt</label>
          <textarea id="prompt" className="input textarea" rows={6} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="cron">When · {describeCron(cron)}</label>
          <div className="chips">
            {PRESETS.map((p) => (
              <button key={p.cron} type="button" className="chip" aria-pressed={cron === p.cron} onClick={() => setCron(p.cron)}>{p.label}</button>
            ))}
          </div>
          <input id="cron" className="input mono" value={cron} onChange={(e) => setCron(e.target.value)} autoCapitalize="none" spellCheck={false} />
        </div>
        <div className="field">
          <label htmlFor="tz">Time zone</label>
          <input id="tz" className="input" value={tz} onChange={(e) => setTz(e.target.value)} autoCapitalize="none" spellCheck={false} />
        </div>
        <button type="submit" className="btn btn-ink btn-block" disabled={!ok || create.isPending}>Create schedule</button>
      </form>
    </>
  )
}
