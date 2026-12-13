// Scheduled runs: queries, writes and the bits of cron the UI explains in words.
import { create } from '@bufbuild/protobuf'
import { useQuery } from '@tanstack/react-query'
import {
  ScheduledRunConfigSchema,
  ScheduledRunExecutionState,
  ScheduledRunService,
  type ScheduledRun,
  type ScheduledRunConfig,
} from '../../gen/kagent/api/v1/scheduled_runs_pb'
import { useAppNamespace } from '../../api'
import { everyPage, newRequestId } from '../../kagentApi'
import { rpc } from '../../rpc'

const svc = () => rpc(ScheduledRunService)

/** The schedules whose agent is in the app's namespace. */
export function useSchedules() {
  const ns = useAppNamespace()
  return useQuery({
    queryKey: ['schedules'],
    queryFn: () => everyPage(async (page) => {
      const r = await svc().listScheduledRuns({ page })
      return { items: r.scheduledRuns, next: r.page?.nextPageToken }
    }),
    select: (all) => all.filter((r) => r.agent?.namespace === ns),
    refetchInterval: 30_000,
  })
}

export function useSchedule(id: string) {
  return useQuery({
    queryKey: ['schedule', id],
    queryFn: async () => (await svc().getScheduledRun({ scheduledRunId: id })).scheduledRun,
  })
}

/** Recent runs; polled quickly while one is in flight, so Run now shows its progress. */
export function useExecutions(id: string, enabled = true) {
  return useQuery({
    queryKey: ['schedule', id, 'executions'],
    enabled,
    queryFn: async () => (await svc().listScheduledRunExecutions({ scheduledRunId: id, page: { limit: 25 } })).executions,
    refetchInterval: (q) => (q.state.data?.some((e) => isLive(e.state)) ? 3_000 : 30_000),
  })
}

type ConfigFields = Pick<ScheduledRunConfig, 'name' | 'schedule' | 'timeZone' | 'prompt' | 'paused' | 'executionTimeout'>

const configOf = (c: Partial<ConfigFields>) =>
  create(ScheduledRunConfigSchema, {
    name: c.name, schedule: c.schedule, timeZone: c.timeZone, prompt: c.prompt, paused: c.paused,
    executionTimeout: c.executionTimeout,
  })

/** Update with the schedule's etag (the controller refuses a stale one), changing only `patch`. */
export async function updateSchedule(run: ScheduledRun, patch: Partial<ConfigFields>) {
  const config = configOf({ ...run.config, ...patch })
  return (await svc().updateScheduledRun({ scheduledRunId: run.id, etag: run.etag, config })).scheduledRun
}

export async function runNow(run: ScheduledRun) {
  return (await svc().triggerScheduledRun({ scheduledRunId: run.id, requestId: newRequestId() })).execution
}

export const deleteSchedule = (run: ScheduledRun) => svc().deleteScheduledRun({ scheduledRunId: run.id })

export async function createSchedule(agent: { namespace: string; name: string }, cfg: Partial<ConfigFields>) {
  const config = configOf(cfg)
  return (await svc().createScheduledRun({ agent, config, requestId: newRequestId() })).scheduledRun
}

export const EXEC_LABEL: Record<ScheduledRunExecutionState, string> = {
  [ScheduledRunExecutionState.UNSPECIFIED]: 'unknown',
  [ScheduledRunExecutionState.PENDING]: 'pending',
  [ScheduledRunExecutionState.RUNNING]: 'running',
  [ScheduledRunExecutionState.SUCCEEDED]: 'succeeded',
  [ScheduledRunExecutionState.FAILED]: 'failed',
  [ScheduledRunExecutionState.TIMED_OUT]: 'timed out',
}

export const execTone = (s: ScheduledRunExecutionState): 'ok' | 'warn' | 'bad' | 'idle' =>
  s === ScheduledRunExecutionState.SUCCEEDED ? 'ok'
    : s === ScheduledRunExecutionState.FAILED || s === ScheduledRunExecutionState.TIMED_OUT ? 'bad'
      : s === ScheduledRunExecutionState.RUNNING || s === ScheduledRunExecutionState.PENDING ? 'warn' : 'idle'

export const isLive = (s: ScheduledRunExecutionState) =>
  s === ScheduledRunExecutionState.PENDING || s === ScheduledRunExecutionState.RUNNING

/** Presets offered on a phone, where typing cron is no fun. */
export const PRESETS: { label: string; cron: string }[] = [
  { label: 'Every hour', cron: '0 * * * *' },
  { label: 'Every morning', cron: '0 8 * * *' },
  { label: 'Weekdays 9:00', cron: '0 9 * * 1-5' },
  { label: 'Mondays 9:00', cron: '0 9 * * 1' },
]

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const pad = (n: string) => n.padStart(2, '0')

/** Plain words for the common shapes of cron; the expression itself otherwise. */
export function describeCron(expr: string): string {
  const f = expr.trim().split(/\s+/)
  if (f.length !== 5) return expr
  const [min, hour, dom, mon, dow] = f
  const num = (s: string) => /^\d+$/.test(s)
  if (dom !== '*' || mon !== '*') return expr
  if (num(min) && hour === '*' && dow === '*') return min === '0' ? 'Every hour' : `Every hour at :${pad(min)}`
  if (/^\*\/\d+$/.test(min) && hour === '*' && dow === '*') return `Every ${min.slice(2)} minutes`
  if (!num(min) || !num(hour)) return expr
  const at = `${pad(hour)}:${pad(min)}`
  if (dow === '*') return `Every day at ${at}`
  if (dow === '1-5') return `Weekdays at ${at}`
  if (num(dow) && +dow < 7) return `${DAYS[+dow]}s at ${at}`
  return expr
}

export const defaultTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
