// One schedule, essentials first: what it runs (name, agent) and Run now; the prompt (the thing you edit
// most); when it runs; its recent runs (each opens its chat, which then swipes through the runs); then delete
// and the facts. Swipe the page (anywhere but a field or button) left/right for the next/previous schedule, in
// the order Schedules lists them.
import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { errorText } from '../../api'
import { Chevron, StatusDot } from '../../components/Icons'
import { TopBar, useShell } from '../../components/Layout'
import { Pager, PagerPos, neighbours } from '../../components/Pager'
import type { ScheduledRun } from '../../gen/kagent/api/v1/scheduled_runs_pb'
import { useWrite } from '../../hooks'
import { relTime, tsDate } from '../../kagentApi'
import { PauseSwitch, RunNowButton } from './SchedulesPage'
import { describeCron } from './cron'
import { EXEC_LABEL, PRESETS, deleteSchedule, execTone, updateSchedule, useExecutions, useSchedule, useSchedules } from './schedules'

export function ScheduleDetailPage() {
  const { id = '' } = useParams()
  const run = useSchedule(id)
  const r = run.data
  const sib = neighbours((useSchedules().data ?? []).map((s) => s.id), id)
  return (
    <>
      <TopBar back="/schedules" backLabel="Schedules">
        <PagerPos sib={sib} what="Schedule" />
      </TopBar>
      {run.error && <section className="section"><p className="error">{errorText(run.error)}</p></section>}
      <Pager sib={sib} to={(to) => `/schedules/${to}`} ignore="button, input, textarea, select, label">
        {r?.id === id && <Detail run={r} />}
      </Pager>
    </>
  )
}

function Detail({ run }: { run: ScheduledRun }) {
  const navigate = useNavigate()
  const { toast } = useShell()
  const c = run.config!
  const agentPath = `/chats/${run.agent?.namespace}/${run.agent?.name}`
  const execs = useExecutions(run.id)
  const del = useWrite(() => deleteSchedule(run))

  return (
    <>
      <section className="hero">
        <h1 className="title">{c.name || 'Untitled'}</h1>
        <p className="lede">Runs <Link className="ul" to={agentPath}>{run.agent?.name}</Link> · {run.agent?.namespace}</p>
        <div className="row-actions">
          <RunNowButton run={run} onStarted={(sid) => navigate(`${agentPath}/${sid}?schedule=${run.id}`)} />
          <PauseSwitch run={run} labelled />
        </div>
      </section>

      <section className="section">
        <PromptEditor run={run} />
      </section>

      <section className="section">
        <WhenEditor run={run} />
        <p className="hint">{c.paused ? 'Paused.' : `Next run ${relTime(tsDate(run.nextExecutionTime))}.`}</p>
      </section>

      <section className="section">
        <p className="eyebrow">Recent runs</p>
        {execs.data?.length === 0 && <p className="hint">It has not run yet.</p>}
        <ul className="list" aria-label="Recent runs">
          {execs.data?.map((e) => {
            const when = tsDate(e.createdAt)
            const body = (
              <>
                <StatusDot tone={execTone(e.state)} label={EXEC_LABEL[e.state]} />
                <div className="row-body">
                  <span className="row-name">{EXEC_LABEL[e.state]}</span>
                  <span className="row-meta">
                    {e.trigger.case === 'manualRequestId' ? 'run now' : 'scheduled'} · {relTime(when)}
                    {e.failureReason ? ` · ${e.failureReason}` : ''}
                  </span>
                </div>
                {e.sessionId && <Chevron />}
              </>
            )
            return (
              <li key={e.id}>
                {e.sessionId ? <Link className="row" to={`${agentPath}/${e.sessionId}?schedule=${run.id}`}>{body}</Link> : <div className="row">{body}</div>}
              </li>
            )
          })}
        </ul>
      </section>

      <section className="section">
        <button type="button" className="btn btn-danger" disabled={del.isPending} onClick={() => {
          if (!window.confirm(`Delete the schedule “${c.name}”?`)) return
          del.mutate(undefined, {
            onSuccess: () => {
              toast('Schedule deleted')
              navigate('/schedules', { replace: true })
            },
            onError: (e) => toast(errorText(e)),
          })
        }}>Delete schedule</button>
      </section>

      <section className="section facts">
        <dl className="kv">
          <dt>timeout</dt><dd>{c.executionTimeout ? `${Number(c.executionTimeout.seconds) / 60} min` : '15 min (default)'}</dd>
          <dt>created</dt><dd>{tsDate(run.createdAt)?.toLocaleString()}</dd>
          <dt>updated</dt><dd>{tsDate(run.updatedAt)?.toLocaleString()}</dd>
          <dt>id</dt><dd className="mono">{run.id}</dd>
        </dl>
      </section>
    </>
  )
}

/** The prompt saves on blur (with a toast), and Save shows only while there is something to save. */
/**
 * The text of a field that saves as it goes. A newer saved value replaces it only while nothing unsaved is typed
 * in it: the save of this field's own text landing, or of its neighbour's, must not take what was typed since.
 * `sent` marks a text as handed to a save, so the saved form of it (the server may tidy it) is taken too.
 */
function useFieldText(saved: string) {
  const [text, setText] = useState(saved)
  const last = useRef(saved)
  const sentText = useRef(saved)
  useEffect(() => {
    const was = last.current
    last.current = saved
    setText((cur) => (cur === was || cur === sentText.current ? saved : cur))
  }, [saved])
  const sent = (v: string) => { sentText.current = v }
  return [text, setText, sent] as const
}

function PromptEditor({ run }: { run: ScheduledRun }) {
  const { toast } = useShell()
  const saved = run.config?.prompt ?? ''
  const [text, setText, sent] = useFieldText(saved)
  const save = useWrite((prompt: string) => updateSchedule(run, { prompt }))
  const dirty = text !== saved
  const commit = () => {
    if (!dirty || save.isPending) return
    if (!text.trim()) {
      toast('The prompt cannot be empty')
      return
    }
    sent(text)
    save.mutate(text, { onSuccess: () => toast('Prompt saved'), onError: (e) => toast(errorText(e)) })
  }
  return (
    <div className="field">
      <label htmlFor="prompt">Prompt</label>
      <textarea id="prompt" className="input textarea" rows={8} value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} />
      {dirty && (
        <div className="row-actions">
          <button type="button" className="btn btn-ink btn-sm" onMouseDown={(e) => e.preventDefault()} onClick={commit} disabled={save.isPending}>Save prompt</button>
          <button type="button" className="btn btn-sm" onMouseDown={(e) => e.preventDefault()} onClick={() => setText(saved)}>Undo</button>
        </div>
      )}
    </div>
  )
}

function WhenEditor({ run }: { run: ScheduledRun }) {
  const { toast } = useShell()
  const c = run.config!
  const [cron, setCron, sentCron] = useFieldText(c.schedule)
  const [tz, setTz, sentTz] = useFieldText(c.timeZone)
  const save = useWrite((v: { schedule: string; timeZone: string }) => updateSchedule(run, v))
  // What the save underway is writing. Enter and then the blur it causes commit the same values twice, and the
  // second would go with the etag the first is using up.
  const sending = useRef<{ schedule: string; timeZone: string } | null>(null)
  const commit = (schedule = cron, timeZone = tz) => {
    if (schedule === c.schedule && timeZone === c.timeZone) return
    if (sending.current?.schedule === schedule && sending.current.timeZone === timeZone) return
    const v = { schedule, timeZone }
    sending.current = v
    sentCron(schedule)
    sentTz(timeZone)
    save.mutate(v, {
      onSuccess: () => toast('Schedule saved'),
      onError: (e) => toast(errorText(e)),
      onSettled: () => { if (sending.current === v) sending.current = null },
    })
  }
  return (
    <div className="stack">
      <div className="field">
        <label htmlFor="cron">When · {describeCron(cron)}</label>
        <input id="cron" className="input mono" value={cron} onChange={(e) => setCron(e.target.value)}
          onBlur={() => commit()} onKeyDown={(e) => e.key === 'Enter' && commit()} autoCapitalize="none" spellCheck={false} />
      </div>
      <div className="chips">
        {PRESETS.map((p) => (
          <button key={p.cron} type="button" className="chip" aria-pressed={cron === p.cron}
            // Keep the focus where it is: a blur would first commit the typed text, with the etag this needs.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => { setCron(p.cron); commit(p.cron) }}>{p.label}</button>
        ))}
      </div>
      <div className="field">
        <label htmlFor="tz">Time zone</label>
        <input id="tz" className="input" value={tz} placeholder="UTC" onChange={(e) => setTz(e.target.value)}
          onBlur={() => commit()} onKeyDown={(e) => e.key === 'Enter' && commit()} autoCapitalize="none" spellCheck={false} />
      </div>
    </div>
  )
}
