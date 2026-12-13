// A chat, full screen on phones: the transcript, then any question the agent is waiting on (tool approval or
// ask-user), then the composer pinned to the bottom (above the keyboard: index.html asks for
// interactive-widget=resizes-content). The conversation logic is kagent's own (vendored useConversation).
// Swipe left/right for the next/previous chat of the list it was opened from: the agent's chats, Recent (?from=recent)
// or a schedule's runs (?schedule=).
// A message sent while the agent is still working waits in a queue (a dashed bubble, kept in this browser) and
// goes when the turn ends; "Send now" stops the running turn and sends it at once.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { errorText } from '../../api'
import { Back, Check, Cross, Down, Mic, Send, Stop, ToolIcon } from '../../components/Icons'
import { Markdown } from '../../components/Markdown'
import { useShell } from '../../components/Layout'
import { reducedMotion, useSwipe } from '../../components/useSwipe'
import { useConversation } from '../../kagent/hooks/useConversation'
import type { PendingRequest, ToolApprovalDecision } from '../../kagent/conversation/hitl'
import type { ConversationMessage, ConversationPart } from '../../kagent/conversation/types'
import { randomId } from '../../kagent/randomId'
import { useDictation, withSpoken } from '../../kagent/useDictation'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { SessionService, type Session } from '../../gen/kagent/api/v1/sessions_pb'
import { rpc } from '../../rpc'
import { useExecutions } from '../schedules/schedules'
import { useAgentSessions, useRecentChats, type Chat } from './sessions'
import { useTitler } from './titler'
import { elapsed, layoutTranscript, SHOW_ELAPSED_MS, tally, type ToolCall } from './toolActivity'

export function ChatPage() {
  // A fresh conversation (and composer) per chat: swiping to the next one remounts.
  const { session = '' } = useParams()
  return <ChatView key={session} />
}

// Presses here are not chat swipes: code and tables scroll sideways in their own frames, and the composer and
// cards hold text and controls.
const NO_SWIPE = '.md-pre, .md-scroll, .tool pre, pre.data, input, textarea, select, button, .composer'

/** Where a chat was opened from, kept in its URL so a swipe or a reload stays there: a schedule's runs, Recent
 * (every agent's chats), or by default the agent's own list. */
type Origin = { schedule: string } | 'recent' | 'agent'

/** The chats a swipe moves through, in the order of the list the chat was opened from, each with its page. */
function useSiblings(ns: string, agent: string, session: string, from: Origin) {
  const sessions = useAgentSessions(ns, agent, false, from === 'agent')
  const recent = useRecentChats(false, from === 'recent')
  const execs = useExecutions(typeof from === 'object' ? from.schedule : '', typeof from === 'object')
  const here = (id: string) => `/chats/${ns}/${agent}/${id}`
  const paths = typeof from === 'object'
    ? [...new Set((execs.data ?? []).map((e) => e.sessionId).filter(Boolean))].map((id) => ({ id, path: here(id) }))
    : from === 'recent'
      ? (recent.data ?? []).flatMap((s) => {
          const ref = s.agent?.ref
          return ref ? [{ id: s.id, path: `/chats/${ref.namespace}/${ref.name}/${s.id}` }] : []
        })
      : (sessions.data ?? []).map((s) => ({ id: s.id, path: here(s.id) }))
  const i = paths.findIndex((p) => p.id === session)
  return {
    index: i,
    total: i < 0 ? 0 : paths.length,
    prev: i > 0 ? paths[i - 1].path : undefined,
    next: i >= 0 && i < paths.length - 1 ? paths[i + 1].path : undefined,
  }
}

function ChatView() {
  const { ns = '', agent = '', session = '' } = useParams()
  const [params] = useSearchParams()
  const schedule = params.get('schedule')
  const from: Origin = schedule ? { schedule } : params.get('from') === 'recent' ? 'recent' : 'agent'
  const navigate = useNavigate()
  const location = useLocation()
  const conv = useConversation({ id: session, agent: `${ns}/${agent}` })
  const meta = useQuery({
    queryKey: ['session', session],
    queryFn: async () => (await rpc(SessionService).getSession({ sessionId: session })).session,
  })
  const busy = conv.phase === 'streaming'
  // The tool block of the turn in progress (after the reader's last message) updates in place; earlier ones
  // show their summary.
  const items = layoutTranscript(conv.messages)
  const turnLive = busy || conv.turnPhase === 'sending' || conv.turnPhase === 'working' || !!conv.pendingQuestion
  const lastUser = items.findLastIndex((it) => it.kind === 'bubble' && it.message.role === 'user')
  const lastTools = items.findLastIndex((it) => it.kind === 'tools')
  const liveAt = turnLive && lastTools > lastUser ? lastTools : -1
  const end = useRef<HTMLDivElement>(null)
  const strip = useRef<HTMLDivElement>(null)
  const sib = useSiblings(ns, agent, session, from)
  const entered = (location.state as { enter?: 'next' | 'prev' } | null)?.enter
  const { toast } = useShell()
  const qc = useQueryClient()
  const queue = useQueue(session)

  // Each finished turn re-titles the chat from its latest exchanges (read back from kagent, so the answer is
  // the one it stored).
  const titler = useTitler()
  const phase = conv.turnPhase
  const lastPhase = useRef(phase)
  useEffect(() => {
    if (phase === 'completed' && lastPhase.current !== 'completed') void titler?.title({ id: session, agent: { namespace: ns, name: agent } })
    lastPhase.current = phase
  }, [phase, titler, session, ns, agent])

  // Tap the title to rename the chat. The next finished turn may title it again.
  const rename = async () => {
    const typed = window.prompt('Chat name (the next turn may retitle it)', meta.data?.name ?? '')
    if (typed === null) return
    // kagent's name pattern: at most 200 characters, no control characters, no space at either end.
    const name = typed.replace(/\p{Cc}/gu, ' ').replace(/[\s\p{Z}]+/gu, ' ').trim().slice(0, 200).trim()
    try {
      await rpc(SessionService).updateSessionName({ sessionId: session, name })
      qc.setQueryData<Session>(['session', session], (old) => (old ? { ...old, name } : old))
      qc.setQueriesData<Chat[]>({ queryKey: ['sessions'] }, (old) => old?.map((c) => (c.id === session ? { ...c, name } : c)))
    } catch (e) {
      toast(errorText(e))
    }
  }

  // Swipe left for the next chat, right for the previous one; the transcript follows the finger.
  const move = (x: number, animate: boolean) => {
    const el = strip.current
    if (!el) return
    el.style.transition = animate ? 'transform .18s ease-out' : 'none'
    el.style.transform = x ? `translateX(${x}px)` : ''
  }
  useSwipe(strip, {
    axis: 'x',
    edge: 24,
    ignore: NO_SWIPE,
    enabled: sib.total > 1,
    onMove: (d) => {
      if (reducedMotion()) return
      move((d < 0 ? sib.next : sib.prev) ? d : d / 4, false)
    },
    onEnd: (d, v) => {
      const to = d < 0 ? sib.next : sib.prev
      const w = strip.current?.clientWidth ?? window.innerWidth
      const far = Math.abs(d) > Math.max(80, w * 0.3)
      const flick = Math.abs(d) > 40 && Math.abs(v) > 0.5 && Math.sign(v) === Math.sign(d)
      if (!to || !(far || flick)) return move(0, !reducedMotion())
      const go = () => navigate(`${to}${location.search}`, {
        replace: true, state: { enter: d < 0 ? 'next' : 'prev' },
      })
      if (reducedMotion()) return go()
      move(d < 0 ? -w : w, true)
      window.setTimeout(go, 170)
    },
    onCancel: () => move(0, !reducedMotion()),
  })

  // Double-tapping a table lets it run wide (no wrapping, scroll sideways); one such table at a time.
  useTableUnwrap(strip)

  // Keep the newest words in view as they stream, unless the user has scrolled up to read: then the page stays
  // where they put it until they scroll back to the bottom (or send a message), and a ↓ button over the composer
  // says more has arrived below.
  const { following, behind, setBehind, jump } = useFollowBottom(end)
  const last = conv.messages.at(-1)
  const lastLen = last ? JSON.stringify(last.parts).length : 0
  const lastRole = last?.role
  const count = conv.messages.length
  const seenCount = useRef(0)
  useLayoutEffect(() => {
    if (count > seenCount.current && lastRole === 'user') following.current = true
    seenCount.current = count
    if (following.current) end.current?.scrollIntoView({ block: 'end' })
    else setBehind(true)
  }, [count, lastLen, lastRole, conv.pendingQuestion, queue.items.length, following, setBehind])

  // A phone that slept dropped the stream; when it wakes, read what happened meanwhile.
  const { refreshTranscript } = conv
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible' && !busy) void refreshTranscript()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [busy, refreshTranscript])

  // ---------- the queue ----------
  // Stop holds the queue (the reader wanted things to stop), as does a failed turn; sending or Send now
  // releases it. A send kagent refuses as busy goes back to the front and is tried again after a pause
  // (doubling up to 15 s) while the page follows the turn that is running.
  const [held, setHeld] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [holdUntil, setHoldUntil] = useState(0)
  const backoff = useRef(0)
  const flushing = useRef(false)
  const question = !!conv.pendingQuestion
  const working = busy || conv.turnPhase === 'sending' || conv.turnPhase === 'working'
  const failed = conv.turnPhase === 'failed'
  const [, wake] = useState(0)
  useEffect(() => {
    if (holdUntil <= Date.now()) return
    const t = window.setTimeout(() => wake((n) => n + 1), holdUntil - Date.now() + 10)
    return () => window.clearTimeout(t)
  }, [holdUntil])
  const refused = (text: string) => {
    queue.add(text, true)
    backoff.current = Math.min(backoff.current ? backoff.current * 2 : 2000, 15_000)
    setHoldUntil(Date.now() + backoff.current)
  }
  // The send marks the turn started before it first waits, so the guard only has to cover the call itself
  // (held for the whole turn, it would miss the moment a stopped turn frees the queue).
  const sendOne = async (text: string) => {
    flushing.current = true
    let sent: Promise<'sent' | 'busy'>
    try {
      sent = conv.send(text)
    } finally {
      flushing.current = false
    }
    if ((await sent) === 'busy') refused(text)
    else backoff.current = 0
  }
  const ready = !working && !question && !failed && !held && !stopping && !conv.isLoadingHistory && !conv.historyError &&
    holdUntil <= Date.now()
  const nextQueued = queue.items[0]
  useEffect(() => {
    if (!ready || !nextQueued || flushing.current) return
    queue.remove(nextQueued.id)
    void sendOne(nextQueued.text)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, nextQueued])

  const submit = async (text: string) => {
    setHeld(false)
    // A message while the agent asks something is the answer; otherwise wait behind the turn and the queue.
    if (!question && (working || queue.items.length > 0 || flushing.current || conv.isLoadingHistory)) return queue.add(text)
    await sendOne(text)
  }
  const stop = async () => {
    setHeld(true)
    await conv.cancel()
  }
  const sendNow = async (id: string) => {
    const q = queue.items.find((it) => it.id === id)
    if (!q) return
    setHeld(false)
    backoff.current = 0
    setHoldUntil(0)
    if (question || failed || !working) {
      // Nothing to stop: send it now (while a question waits, it is the answer).
      queue.remove(id)
      await sendOne(q.text)
      return
    }
    // Stop the running turn, then the queue sends this one first. Held until kagent has the cancel, or the send
    // would race it and be refused as busy.
    queue.toFront(id)
    setStopping(true)
    try {
      await conv.cancel()
    } finally {
      setStopping(false)
    }
  }
  const queueHint = stopping ? 'Stopping the current turn…'
    : question ? 'Queued until you answer the question above.'
    : failed ? 'The last turn failed, so the queue waits. Send now sends one.'
    : held ? 'Stopped, so the queue waits. Send now sends one.'
    : working ? 'Sends when the agent finishes. Send now stops the current turn.'
    : 'Sending…'

  return (
    <div className="chat">
      <header className="topbar chat-top">
        {schedule ? (
          <Link className="icon-btn" to={`/schedules/${schedule}`} aria-label="Back to the schedule"><Back /></Link>
        ) : from === 'recent' ? (
          <Link className="icon-btn" to="/chats" aria-label="Back to recent chats"><Back /></Link>
        ) : (
          <Link className="icon-btn" to={`/chats/${ns}/${agent}`} aria-label={`Back to ${agent}`}><Back /></Link>
        )}
        <button type="button" className="chat-title" aria-label={`Rename chat ${meta.data?.name || 'New chat'}`}
          onClick={() => void rename()}>
          <span className="row-name one-line">{meta.data?.name || 'New chat'}</span>
          <span className="row-meta one-line">{agent}</span>
        </button>
        {sib.total > 1 && (
          <span className="chat-pos">
            <span className="sr-only">{schedule ? 'Run' : 'Chat'} </span>{sib.index + 1} of {sib.total}
          </span>
        )}
      </header>
      <div ref={strip} className={`transcript${entered ? ` enter-${entered}` : ''}`} aria-label="Transcript" aria-live="polite">
        {conv.isLoadingHistory && <p className="hint center">Loading…</p>}
        {conv.historyError && <p className="error">{errorText(conv.historyError)}</p>}
        {!conv.isLoadingHistory && conv.messages.length === 0 && !conv.historyError && (
          <p className="hint center">Say something to {agent}.</p>
        )}
        {items.map((it, i) => it.kind === 'bubble'
          ? <Bubble key={it.key} m={it.message} />
          : <ToolActivity key={it.key} calls={it.calls} live={i === liveAt}
              approval={i === liveAt && conv.pendingQuestion?.kind === 'tool_approval'} />)}
        {(conv.turnPhase === 'sending' || conv.turnPhase === 'working') && liveAt !== items.length - 1 ? (
          <div className="typing" role="status" aria-label="The agent is working"><span /><span /><span /></div>
        ) : null}
        {conv.turnError && (
          <div className="error">
            {errorText(conv.turnError)}{' '}
            <button type="button" className="link-btn" onClick={() => void conv.retry().then((r) => {
              if (r === 'busy') toast('The agent is still working on an earlier message.')
            })}>Retry</button>
          </div>
        )}
        {conv.pendingQuestion && <Question q={conv.pendingQuestion} conv={conv} />}
        {queue.items.length > 0 && (
          <section className="queued" aria-label="Queued messages">
            {queue.items.map((q) => (
              <div key={q.id} className="bubble bubble-user bubble-queued">
                <p className="queued-text"><span className="sr-only">Queued: </span>{q.text}</p>
                <div className="queued-actions">
                  <button type="button" className="queued-btn" onClick={() => void sendNow(q.id)}>Send now</button>
                  <button type="button" className="queued-btn" aria-label="Remove queued message" onClick={() => queue.remove(q.id)}>Remove</button>
                </div>
              </div>
            ))}
            <p className="hint queued-hint" role="status">{queueHint}</p>
          </section>
        )}
        <div ref={end} className="chat-end" />
      </div>
      <Composer busy={working} onSend={submit} onStop={stop} onJump={behind ? jump : undefined}
        waiting={!!conv.pendingQuestion && conv.pendingQuestion.kind !== 'unknown'} />
    </div>
  )
}

function Bubble({ m }: { m: ConversationMessage }) {
  return (
    <div className={`bubble bubble-${m.role}`}>
      {m.parts.map((p, i) => <Part key={i} p={p} agent={m.role !== 'user'} />)}
    </div>
  )
}

function Part({ p, agent }: { p: ConversationPart; agent: boolean }) {
  switch (p.kind) {
    case 'text':
      return agent ? <Markdown text={p.text} /> : <div className="prose">{p.text}</div>
    case 'data':
      // Tool calls and results are drawn by ToolActivity; anything else structured is shown as it is.
      return <pre className="data">{JSON.stringify(p.data, null, 2)}</pre>
    case 'tool_approval':
      return (
        <div className="hitl-record">
          {p.approval.tools.map((t) => {
            const d = p.approval.decisions.find((x) => x.id === t.id)
            return <div key={t.id}>{d?.approved ? <Check /> : <Cross />} {t.name} {d?.approved ? 'approved' : 'rejected'}</div>
          })}
        </div>
      )
    case 'ask_user':
      return (
        <div className="hitl-record">
          {p.interaction.questions.map((q, i) => (
            <div key={i}><span className="muted">{q.question}</span> — {p.interaction.answers[i]?.join(', ')}</div>
          ))}
        </div>
      )
    case 'file':
      return <div className="file mono">📎 {p.name}</div>
  }
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** One run of tool activity as a single bordered block. While its turn runs, the line says what is being
 * called and updates in place; afterwards it sums up. Counts of finished (green) and failed (red) calls show
 * only once one has failed. Tap it for each call with its arguments and result. */
function ToolActivity({ calls, live, approval }: { calls: ToolCall[]; live: boolean; approval: boolean }) {
  const t = tally(calls, live)
  const current = t.running.at(-1)
  // A call that runs long shows how long (from 20 s), so a slow tool reads as working, not stuck.
  const now = useNow(live && !approval && t.running.length > 0)
  const ran = (c: ToolCall | undefined) =>
    live && !approval && c?.status === 'running' && c.startedAt !== undefined && now - c.startedAt >= SHOW_ELAPSED_MS
      ? elapsed(now - c.startedAt) : undefined
  const line = !live ? `Used ${plural(t.total, 'tool')}`
    : approval && current ? `Waiting for approval: ${current.name}`
    : current ? `Calling ${current.name}…`
    : `Used ${plural(t.total, 'tool')} so far…`
  const took = ran(current)
  return (
    <details className={`toolrun${live ? ' live' : ''}`}>
      <summary aria-label={`Tool activity: ${line}${t.bad ? `, ${t.ok} finished, ${t.bad} failed` : ''}`}>
        {live ? <span className="toolrun-spin" aria-hidden="true" /> : <span className="toolrun-mark" aria-hidden="true"><ToolIcon size={16} /></span>}
        <span className="toolrun-line">
          <span className="toolrun-what">{line}</span>
          {took && <span className="toolrun-time" aria-label={`running for ${took}`}> {took}</span>}
          {t.bad > 0 && <> · <span className="toolrun-ok">{t.ok} finished</span> · <span className="toolrun-bad">{t.bad} failed</span></>}
        </span>
      </summary>
      <ul className="toolrun-list" aria-label="Tool calls">
        {calls.map((c) => {
          const state = c.status === 'running' && !live ? 'failed' : c.status
          return (
            <li key={c.id}>
              <details className="tool">
                <summary>
                  {state === 'running' ? <span className="toolrun-spin" aria-label="Running" />
                    : state === 'ok' ? <span className="toolrun-ok" aria-label="Finished"><Check /></span>
                    : <span className="toolrun-bad" aria-label="Failed"><Cross /></span>}
                  {c.name}
                  {ran(c) && <span className="toolrun-time"> {ran(c)}</span>}
                </summary>
                {c.args !== undefined && <pre>{JSON.stringify(c.args, null, 2)}</pre>}
                {c.result && <pre className="tool-result">{JSON.stringify(c.result.data.response ?? c.result.data, null, 2)}</pre>}
              </details>
            </li>
          )
        })}
      </ul>
    </details>
  )
}

type Conv = ReturnType<typeof useConversation>

function Question({ q, conv }: { q: PendingRequest; conv: Conv }) {
  const { toast } = useShell()
  const [busy, setBusy] = useState(false)
  const act = (fn: () => Promise<void>) => {
    setBusy(true)
    fn().catch((e) => toast(errorText(e))).finally(() => setBusy(false))
  }
  if (q.kind === 'tool_approval') {
    const all = (approved: boolean): ToolApprovalDecision[] => q.tools.map((t) => ({ id: t.id, approved }))
    return (
      <section className="question" aria-label="Approval needed">
        <p className="eyebrow">Approval needed{q.askedBy ? ` · ${q.askedBy}` : ''}</p>
        {q.hint && <p>{q.hint}</p>}
        {q.tools.map((t) => (
          <details key={t.id} className="tool" open={q.tools.length === 1}>
            <summary><span className="tape tape-o">run?</span> {t.name}</summary>
            <pre>{JSON.stringify(t.args, null, 2)}</pre>
          </details>
        ))}
        <div className="row-actions">
          <button type="button" className="btn btn-ink" disabled={busy} onClick={() => act(() => conv.answerToolApproval(all(true)))}>
            <Check /> Approve
          </button>
          <button type="button" className="btn btn-danger" disabled={busy} onClick={() => act(() => conv.answerToolApproval(all(false)))}>
            <Cross /> Reject
          </button>
        </div>
      </section>
    )
  }
  if (q.kind === 'ask_user') return <AskUser q={q} busy={busy} onAnswer={(a) => act(() => conv.answerQuestion(a))} />
  return (
    <section className="question">
      <p>The agent is waiting for a reply. Answer below, or</p>
      <button type="button" className="btn" disabled={busy} onClick={() => act(conv.dismissQuestion)}>Give up on it</button>
    </section>
  )
}

function AskUser({ q, busy, onAnswer }: { q: Extract<PendingRequest, { kind: 'ask_user' }>; busy: boolean; onAnswer: (a: string[][]) => void }) {
  const [answers, setAnswers] = useState<string[][]>(() => q.questions.map(() => []))
  const set = (i: number, v: string[]) => setAnswers((a) => a.map((x, j) => (j === i ? v : x)))
  return (
    <section className="question" aria-label="The agent asks">
      <p className="eyebrow">The agent asks{q.askedBy ? ` · ${q.askedBy}` : ''}</p>
      {q.questions.map((qq, i) => (
        <div key={i} className="stack">
          <p>{qq.question}</p>
          {qq.choices.length > 0 ? (
            <div className="chips">
              {qq.choices.map((c) => {
                const on = answers[i].includes(c)
                return (
                  <button key={c} type="button" className="chip" aria-pressed={on}
                    onClick={() => set(i, qq.multiple ? (on ? answers[i].filter((x) => x !== c) : [...answers[i], c]) : [c])}>
                    {c}
                  </button>
                )
              })}
            </div>
          ) : (
            <input className="input" aria-label={qq.question} value={answers[i][0] ?? ''} onChange={(e) => set(i, [e.target.value])} />
          )}
        </div>
      ))}
      <button type="button" className="btn btn-ink" disabled={busy || answers.some((a) => a.length === 0 || !a[0])}
        onClick={() => onAnswer(answers)}>Answer</button>
    </section>
  )
}

function Composer({ busy, waiting, onSend, onStop, onJump }: {
  busy: boolean
  waiting: boolean
  onSend: (text: string) => Promise<void>
  onStop: () => Promise<void>
  /** Set while the reader has scrolled up and more has arrived below: shows the ↓ button. */
  onJump?: () => void
}) {
  // While the agent works, typed text queues (the send button says so); with nothing typed the button stops.
  const [text, setText] = useState('')
  const typedAtMic = useRef('')
  const dictation = useDictation()
  const area = useRef<HTMLTextAreaElement>(null)
  const form = useRef<HTMLFormElement>(null)
  // The composer is sticky over the transcript; its height (it grows with the text) is how far the end of
  // the transcript must scroll clear of it.
  useLayoutEffect(() => {
    const el = form.current
    if (!el) return
    const root = document.documentElement.style
    const ro = new ResizeObserver(() => root.setProperty('--composer-h', `${el.offsetHeight}px`))
    ro.observe(el)
    return () => {
      ro.disconnect()
      root.removeProperty('--composer-h')
    }
  }, [])
  // Grow with the text, up to a third of the screen.
  useLayoutEffect(() => {
    const el = area.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, window.innerHeight / 3)}px`
  }, [text])
  const send = () => {
    const t = text.trim()
    if (!t) return
    dictation.abort()
    setText('')
    void onSend(t)
  }
  return (
    <form ref={form} className="composer" onSubmit={(e) => { e.preventDefault(); send() }}>
      {onJump && <button type="button" className="jump-down" aria-label="More below: jump to the newest" onClick={onJump}><Down /></button>}
      {dictation.error && <p className="error composer-error">{dictation.error}</p>}
      <div className="composer-row">
        {dictation.supported && (
          <button type="button" className={`icon-btn mic${dictation.listening ? ' on' : ''}`}
            aria-label={dictation.listening ? 'Stop dictation' : 'Dictate'} aria-pressed={dictation.listening}
            onClick={() => {
              if (dictation.listening) return dictation.stop()
              typedAtMic.current = text
              dictation.start((spoken, gap) => setText(withSpoken(typedAtMic.current, spoken, gap)))
            }}>
            <Mic />
          </button>
        )}
        <textarea ref={area} className="input composer-input" rows={1} aria-label="Message"
          placeholder={waiting ? 'Or answer in your own words…' : 'Message'}
          value={text} readOnly={dictation.listening} enterKeyHint="send"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // Enter sends on a keyboard; on a phone the send key (enterKeyHint) does, and Enter is a newline.
            if (e.key === 'Enter' && !e.shiftKey && window.matchMedia('(pointer: fine)').matches) {
              e.preventDefault()
              send()
            }
          }} />
        {busy && !text.trim() ? (
          <button type="button" className="icon-btn send stop" aria-label="Stop" onClick={() => void onStop()}><Stop /></button>
        ) : busy ? (
          <button type="submit" className="icon-btn send" aria-label="Queue message"><Send /></button>
        ) : (
          <button type="submit" className="icon-btn send" aria-label="Send" disabled={!text.trim()}><Send /></button>
        )}
      </div>
    </form>
  )
}

interface Queued { id: string; text: string }

const QUEUE_PREFIX = 'kagent-pwa.queue.'

/** Removes every chat's queued messages from this browser: on sign-out, so unsent text is not left for
 * whoever uses it next. (A session that merely ran out keeps them: the same person signs back in.) */
export function clearQueuedMessages() {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i)
      if (k?.startsWith(QUEUE_PREFIX)) localStorage.removeItem(k)
    }
  } catch {
    // Private mode: nothing was kept.
  }
}

/** The chat's queued messages, oldest first, kept in this browser (a reload or a woken phone keeps them). */
function useQueue(session: string) {
  const key = `${QUEUE_PREFIX}${session}`
  const [items, setItems] = useState<Queued[]>(() => {
    try {
      const v: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
      return Array.isArray(v) ? v.filter((q): q is Queued => typeof q?.id === 'string' && typeof q?.text === 'string') : []
    } catch {
      return []
    }
  })
  useEffect(() => {
    try {
      if (items.length) localStorage.setItem(key, JSON.stringify(items))
      else localStorage.removeItem(key)
    } catch {
      // Private mode or full: the queue still works for this page.
    }
  }, [key, items])
  return {
    items,
    add: (text: string, front = false) => setItems((xs) => {
      const q = { id: randomId(), text }
      return front ? [q, ...xs] : [...xs, q]
    }),
    remove: (id: string) => setItems((xs) => xs.filter((q) => q.id !== id)),
    toFront: (id: string) => setItems((xs) => [...xs.filter((q) => q.id === id), ...xs.filter((q) => q.id !== id)]),
  }
}

/** The time, updated every second while `on`. */
function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    setNow(Date.now())
    const t = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [on])
  return on ? now : 0
}

/** How close to the bottom (px) counts as at the bottom. */
const BOTTOM_SLACK = 32

/**
 * Whether the transcript follows new text. A scroll, swipe or wheel upward stops it at once (so the next streamed
 * token can't pull the page back down); reaching the bottom again, by any means, resumes it.
 */
function useFollowBottom(end: RefObject<HTMLElement | null>) {
  const following = useRef(true)
  // Not following, and the transcript has grown since: the ↓ button shows.
  const [behind, setBehind] = useState(false)
  const jump = useCallback(() => {
    following.current = true
    setBehind(false)
    end.current?.scrollIntoView({ block: 'end' })
  }, [end])
  useEffect(() => {
    const doc = document.documentElement
    const atBottom = () => doc.scrollHeight - (window.scrollY + window.innerHeight) <= BOTTOM_SLACK
    let lastY = window.scrollY
    let touch: { x: number; y: number } | undefined
    const onScroll = () => {
      const y = window.scrollY
      if (atBottom()) {
        following.current = true
        setBehind(false)
      }
      // Upward, and not merely the browser clamping after the content shrank.
      else if (y < lastY - 2) following.current = false
      lastY = y
    }
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) following.current = false
    }
    const onTouchStart = (e: TouchEvent) => {
      const t = e.touches[0]
      touch = t && { x: t.clientX, y: t.clientY }
    }
    const onTouchMove = (e: TouchEvent) => {
      const t = e.touches[0]
      if (!touch || !t) return
      const dy = t.clientY - touch.y
      // The finger moving down drags the page up; a sideways swipe (to the next chat) is not reading back.
      if (dy > 6 && dy > Math.abs(t.clientX - touch.x)) following.current = false
    }
    const onKey = (e: KeyboardEvent) => {
      if (['ArrowUp', 'PageUp', 'Home'].includes(e.key) && !(e.target as Element | null)?.closest?.('input, textarea, select')) following.current = false
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('wheel', onWheel, { passive: true })
    window.addEventListener('touchstart', onTouchStart, { passive: true })
    window.addEventListener('touchmove', onTouchMove, { passive: true })
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('wheel', onWheel)
      window.removeEventListener('touchstart', onTouchStart)
      window.removeEventListener('touchmove', onTouchMove)
      window.removeEventListener('keydown', onKey)
    }
  }, [])
  return { following, behind, setBehind, jump }
}

/** A double tap: two taps this close in time (ms) and place (px), each a tap, not a drag. */
const DOUBLE_TAP = { ms: 350, px: 30, still: 10 }

/**
 * Double-tapping a table in a reply stops it wrapping, so it scrolls sideways at its natural width; double-tapping
 * it again wraps it again. Only one table runs wide at a time: double-tapping another wraps the first. Touch taps
 * are timed here (phones' own double-tap zoom is off in the transcript); a mouse double-click does the same.
 */
function useTableUnwrap(root: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = root.current
    if (!el) return
    let wide: Element | undefined
    let down: { x: number; y: number } | undefined
    let lastTap: { t: number; x: number; y: number; table: Element } | undefined
    let touchedAt = 0
    const tableAt = (target: EventTarget | null) => (target as Element | null)?.closest?.('.md .md-scroll') ?? undefined
    const toggle = (table: Element) => {
      if (wide && wide !== table) wide.classList.remove('md-nowrap')
      wide = table.classList.toggle('md-nowrap') ? table : undefined
      // A double tap or click also selects a word; that is not what was meant.
      window.getSelection()?.removeAllRanges()
    }
    const onDown = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') down = { x: e.clientX, y: e.clientY }
    }
    const onUp = (e: PointerEvent) => {
      if (e.pointerType === 'mouse' || !down) return
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y)
      down = undefined
      const table = tableAt(e.target)
      if (!table || moved > DOUBLE_TAP.still) {
        lastTap = undefined
        return
      }
      const now = performance.now()
      if (lastTap && lastTap.table === table && now - lastTap.t < DOUBLE_TAP.ms && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < DOUBLE_TAP.px) {
        lastTap = undefined
        touchedAt = now
        toggle(table)
      } else lastTap = { t: now, x: e.clientX, y: e.clientY, table }
    }
    const onDblClick = (e: MouseEvent) => {
      // Phones may follow a double tap with a dblclick of their own: already handled.
      if (performance.now() - touchedAt < 600) return
      const table = tableAt(e.target)
      if (table) toggle(table)
    }
    el.addEventListener('pointerdown', onDown)
    el.addEventListener('pointerup', onUp)
    el.addEventListener('dblclick', onDblClick)
    return () => {
      el.removeEventListener('pointerdown', onDown)
      el.removeEventListener('pointerup', onUp)
      el.removeEventListener('dblclick', onDblClick)
    }
  }, [root])
}

