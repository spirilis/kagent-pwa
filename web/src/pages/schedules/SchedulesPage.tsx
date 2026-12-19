// Schedules: "New schedule" first, then one row per schedule with what it is, when it next runs and a pause
// switch that saves on change. Swipe a row left for Run now and Pause/Resume (laptops show them in the row).
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { errorText } from '../../api'
import { Chevron, Pause, Play, Plus } from '../../components/Icons'
import { TopBar, useShell } from '../../components/Layout'
import { SwipeRow } from '../../components/SwipeRow'
import type { ScheduledRun } from '../../gen/kagent/api/v1/scheduled_runs_pb'
import { useWrite } from '../../hooks'
import { relTime, tsDate } from '../../kagentApi'
import { describeCron } from './cron'
import { runNow, updateSchedule, useSchedules } from './schedules'

export function SchedulesPage() {
  const runs = useSchedules()
  return (
    <>
      <TopBar />
      <section className="hero"><h1 className="title">Schedules</h1></section>
      <section className="section">
        <ul className="list" aria-label="Schedules">
          <li>
            <Link className="add-row" to="/schedules/new"><span className="add-slot"><Plus /></span>New schedule</Link>
          </li>
          {runs.data?.map((r) => <ScheduleRow key={r.id} run={r} />)}
        </ul>
        {runs.error && <p className="error">{errorText(runs.error)}</p>}
        {runs.data?.length === 0 && <p className="hint">Nothing scheduled yet.</p>}
      </section>
    </>
  )
}

function ScheduleRow({ run }: { run: ScheduledRun }) {
  const c = run.config
  const pause = usePause(run)
  return (
    <SwipeRow id={`schedule-${run.id}`} actions={<>
      <RunNowButton run={run} variant="reveal" />
      <button type="button" className="swipe-act" aria-label={`${pause.paused ? 'Resume' : 'Pause'} ${c?.name}`}
        onClick={() => pause.set(!pause.paused)}>
        {pause.paused ? <Play /> : <Pause />}{pause.paused ? 'Resume' : 'Pause'}
      </button>
    </>}>
      <div className="row sched-row">
        <Link className="row-body" to={`/schedules/${run.id}`} draggable={false}>
          <span className="row-name one-line">{c?.name || 'Untitled'}</span>
          {/* Wraps: cut, it would lose the end of the hours and the time zone. */}
          <span className="row-desc">{describeCron(c?.schedule ?? '')}{c?.timeZone ? ` · ${c.timeZone}` : ''}</span>
          <span className="row-meta one-line">
            {run.agent?.name} · {c?.paused ? 'paused' : `next ${relTime(tsDate(run.nextExecutionTime))}`}
          </span>
        </Link>
        <PauseSwitch run={run} pause={pause} />
        <Link to={`/schedules/${run.id}`} className="icon-btn" aria-label={`Open ${c?.name}`} draggable={false}><Chevron /></Link>
      </div>
    </SwipeRow>
  )
}

/** Active/paused, saved the moment it changes. The wanted state is held until the server agrees. */
export function usePause(run: ScheduledRun) {
  const { toast } = useShell()
  const save = useWrite((paused: boolean) => updateSchedule(run, { paused }))
  const [want, setWant] = useState<boolean | null>(null)
  const paused = want ?? !!run.config?.paused
  useEffect(() => {
    if (want === !!run.config?.paused) setWant(null)
  }, [want, run.config?.paused])
  const set = (p: boolean) => {
    setWant(p)
    save.mutate(p, {
      onSuccess: () => toast(p ? 'Paused' : 'Resumed'),
      onError: (err) => {
        setWant(null)
        toast(errorText(err))
      },
    })
  }
  return { paused, set }
}

export function PauseSwitch({ run, labelled, pause }: { run: ScheduledRun; labelled?: boolean; pause?: ReturnType<typeof usePause> }) {
  const own = usePause(run)
  const { paused, set } = pause ?? own
  return (
    <label className={labelled ? 'check' : 'switch-wrap'}>
      <input type="checkbox" role="switch" className="switch" checked={!paused}
        aria-label={`${run.config?.name}: ${paused ? 'paused' : 'active'}`}
        onChange={(e) => set(!e.target.checked)} />
      {labelled && <span>{paused ? 'Paused' : 'Active'}</span>}
    </label>
  )
}

export function RunNowButton({ run, variant = 'button', onStarted }: {
  run: ScheduledRun
  variant?: 'button' | 'reveal'
  onStarted?: (sessionId: string) => void
}) {
  const { toast } = useShell()
  const go = useWrite(() => runNow(run))
  return (
    <button type="button" className={variant === 'reveal' ? 'swipe-act swipe-act-primary' : 'btn btn-y'}
      aria-label={`Run ${run.config?.name} now`} disabled={go.isPending}
      onClick={() => go.mutate(undefined, {
        onSuccess: (ex) => {
          toast('Started')
          if (ex?.sessionId) onStarted?.(ex.sessionId)
        },
        onError: (e) => toast(errorText(e)),
      })}>
      <Play /> Run now
    </button>
  )
}
