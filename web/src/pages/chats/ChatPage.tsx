// A chat, full screen on phones: the transcript, then any question the agent is waiting on (tool approval or
// ask-user), then the composer pinned to the bottom (above the keyboard: index.html asks for
// interactive-widget=resizes-content). The conversation logic is kagent's own (vendored useConversation).
// Swipe left/right for the agent's next/previous chat (or, opened from a schedule, its next/previous run).
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { errorText } from '../../api'
import { Back, Check, Cross, Mic, Send, Stop } from '../../components/Icons'
import { Markdown } from '../../components/Markdown'
import { useShell } from '../../components/Layout'
import { reducedMotion, useSwipe } from '../../components/useSwipe'
import { useConversation } from '../../kagent/hooks/useConversation'
import type { PendingRequest, ToolApprovalDecision } from '../../kagent/conversation/hitl'
import type { ConversationMessage, ConversationPart } from '../../kagent/conversation/types'
import { useDictation, withSpoken } from '../../kagent/useDictation'
import { useQuery } from '@tanstack/react-query'
import { SessionService } from '../../gen/kagent/api/v1/sessions_pb'
import { rpc } from '../../rpc'
import { useExecutions } from '../schedules/schedules'
import { useAgentSessions } from './sessions'

export function ChatPage() {
  // A fresh conversation (and composer) per chat: swiping to the next one remounts.
  const { session = '' } = useParams()
  return <ChatView key={session} />
}

// Presses here are not chat swipes: code and tables scroll sideways in their own frames, and the composer and
// cards hold text and controls.
const NO_SWIPE = '.md-pre, .md-scroll, .tool pre, pre.data, input, textarea, select, button, .composer'

/** The chats a swipe moves through: the agent's list, or (opened from a schedule) that schedule's runs. */
function useSiblings(ns: string, agent: string, session: string, schedule: string | null) {
  const sessions = useAgentSessions(ns, agent)
  const execs = useExecutions(schedule ?? '', !!schedule)
  const ids = schedule
    ? [...new Set((execs.data ?? []).map((e) => e.sessionId).filter(Boolean))]
    : (sessions.data ?? []).map((s) => s.id)
  const i = ids.indexOf(session)
  return {
    index: i,
    total: i < 0 ? 0 : ids.length,
    prev: i > 0 ? ids[i - 1] : undefined,
    next: i >= 0 && i < ids.length - 1 ? ids[i + 1] : undefined,
  }
}

function ChatView() {
  const { ns = '', agent = '', session = '' } = useParams()
  const [params] = useSearchParams()
  const schedule = params.get('schedule')
  const navigate = useNavigate()
  const location = useLocation()
  const conv = useConversation({ id: session, agent: `${ns}/${agent}` })
  const meta = useQuery({
    queryKey: ['session', session],
    queryFn: async () => (await rpc(SessionService).getSession({ sessionId: session })).session,
  })
  const busy = conv.phase === 'streaming'
  const end = useRef<HTMLDivElement>(null)
  const strip = useRef<HTMLDivElement>(null)
  const sib = useSiblings(ns, agent, session, schedule)
  const entered = (location.state as { enter?: 'next' | 'prev' } | null)?.enter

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
      const go = () => navigate(`/chats/${ns}/${agent}/${to}${location.search}`, {
        replace: true, state: { enter: d < 0 ? 'next' : 'prev' },
      })
      if (reducedMotion()) return go()
      move(d < 0 ? -w : w, true)
      window.setTimeout(go, 170)
    },
    onCancel: () => move(0, !reducedMotion()),
  })

  // Keep the newest words in view as they stream.
  const last = conv.messages.at(-1)
  const lastLen = last ? JSON.stringify(last.parts).length : 0
  useLayoutEffect(() => {
    end.current?.scrollIntoView({ block: 'end' })
  }, [conv.messages.length, lastLen, conv.pendingQuestion])

  // A phone that slept dropped the stream; when it wakes, read what happened meanwhile.
  const { refreshTranscript } = conv
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible' && !busy) void refreshTranscript()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [busy, refreshTranscript])

  return (
    <div className="chat">
      <header className="topbar chat-top">
        {schedule ? (
          <Link className="icon-btn" to={`/schedules/${schedule}`} aria-label="Back to the schedule"><Back /></Link>
        ) : (
          <Link className="icon-btn" to={`/chats/${ns}/${agent}`} aria-label={`Back to ${agent}`}><Back /></Link>
        )}
        <div className="chat-title">
          <span className="row-name one-line">{meta.data?.name || 'New chat'}</span>
          <span className="row-meta one-line">{agent}</span>
        </div>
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
        {conv.messages.map((m) => <Bubble key={m.id} m={m} />)}
        {conv.turnPhase === 'sending' || conv.turnPhase === 'working' ? (
          <div className="typing" role="status" aria-label="The agent is working"><span /><span /><span /></div>
        ) : null}
        {conv.turnError && (
          <div className="error">
            {errorText(conv.turnError)}{' '}
            <button type="button" className="link-btn" onClick={() => void conv.retry()}>Retry</button>
          </div>
        )}
        {conv.pendingQuestion && <Question q={conv.pendingQuestion} conv={conv} />}
        <div ref={end} className="chat-end" />
      </div>
      <Composer busy={busy} onSend={conv.send} onStop={conv.cancel}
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
    case 'data': {
      if (p.dataKind === 'tool_call') {
        const name = String(p.data.name ?? 'tool')
        return (
          <details className="tool">
            <summary><span className="tape tape-k">tool</span> {name}</summary>
            <pre>{JSON.stringify(p.data.args ?? p.data, null, 2)}</pre>
          </details>
        )
      }
      if (p.dataKind === 'tool_result' || p.dataKind === 'tool_not_run') {
        return (
          <details className="tool">
            <summary><span className={`tape ${p.dataKind === 'tool_not_run' ? 'tape-r' : 'tape-w'}`}>
              {p.dataKind === 'tool_not_run' ? 'not run' : 'result'}</span> {String(p.data.name ?? '')}</summary>
            <pre>{JSON.stringify(p.data.response ?? p.data, null, 2)}</pre>
          </details>
        )
      }
      return <pre className="data">{JSON.stringify(p.data, null, 2)}</pre>
    }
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

function Composer({ busy, waiting, onSend, onStop }: {
  busy: boolean
  waiting: boolean
  onSend: (text: string) => Promise<void>
  onStop: () => Promise<void>
}) {
  const [text, setText] = useState('')
  const typedAtMic = useRef('')
  const dictation = useDictation(!busy)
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
    if (!t || busy) return
    dictation.abort()
    setText('')
    void onSend(t)
  }
  return (
    <form ref={form} className="composer" onSubmit={(e) => { e.preventDefault(); send() }}>
      {dictation.error && <p className="error composer-error">{dictation.error}</p>}
      <div className="composer-row">
        {dictation.supported && (
          <button type="button" className={`icon-btn mic${dictation.listening ? ' on' : ''}`}
            aria-label={dictation.listening ? 'Stop dictation' : 'Dictate'} aria-pressed={dictation.listening}
            disabled={busy}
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
        {busy ? (
          <button type="button" className="icon-btn send stop" aria-label="Stop" onClick={() => void onStop()}><Stop /></button>
        ) : (
          <button type="submit" className="icon-btn send" aria-label="Send" disabled={!text.trim()}><Send /></button>
        )}
      </div>
    </form>
  )
}
