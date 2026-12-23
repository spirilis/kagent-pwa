// Live overlay dialog showing what the kagent-pwa-titler agent generator thread is doing in real time
// (user prompt, status phases, expandable tool calls like WebSearch, and streamed output text).
import { useEffect, useMemo, useRef } from 'react'
import type { GenEvent } from '../../api'
import { Cross } from '../../components/Icons'

export interface GeneratorFeedDialogProps {
  open: boolean
  mode: 'generate' | 'refine'
  running: boolean
  titlerAgent?: string
  promptText: string
  events: GenEvent[]
  error: string | null
  onCancel: () => void
  onClose: () => void
  onRetry: () => void
}

interface PairedTool {
  key: string
  id: string
  name: string
  args?: unknown
  response?: unknown
  status: 'running' | 'ok' | 'failed'
}

function statusLabel(phase?: string, message?: string): string {
  if (message) return message
  switch (phase) {
    case 'queued':
      return 'Waiting for a free slot…'
    case 'inventory':
      return 'Reading cluster inventory…'
    case 'session':
      return 'Starting generator turn…'
    case 'submitted':
      return 'Submitted to generator…'
    case 'working':
      return 'Thinking…'
    case 'completed':
      return 'Finishing draft…'
    case 'failed':
      return 'Turn failed'
    case 'canceled':
      return 'Canceled'
    default:
      return ''
  }
}

function formatJson(v: unknown): string {
  if (v === undefined) return ''
  if (typeof v === 'string') return v
  try {
    return JSON.stringify(v, null, 2)
  } catch {
    return String(v)
  }
}

export function GeneratorFeedDialog({
  open,
  mode,
  running,
  titlerAgent,
  promptText,
  events,
  error,
  onCancel,
  onClose,
  onRetry,
}: GeneratorFeedDialogProps) {
  const dlg = useRef<HTMLDialogElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const pressedOutside = useRef(false)
  const stickBottom = useRef(true)

  useEffect(() => {
    const d = dlg.current
    if (!d) return
    if (open && !d.open) d.showModal()
    if (!open && d.open) d.close()
  }, [open])

  const view = useMemo(() => {
    let prompt = promptText
    let status = running ? 'Starting…' : ''
    const toolMap = new Map<string, PairedTool>()
    const tools: PairedTool[] = []
    const artifactOrder: string[] = []
    const artifacts = new Map<string, string>()

    for (const ev of events) {
      if (ev.type === 'prompt' && ev.text) {
        prompt = ev.text
      } else if (ev.type === 'status' || ev.type === 'session') {
        const next = statusLabel(ev.phase, ev.message)
        if (next) status = next
      } else if (ev.type === 'tool_call') {
        const id = ev.id || `call-${tools.length + 1}`
        let entry = toolMap.get(id)
        if (!entry) {
          entry = { key: id, id, name: ev.name || 'tool', args: ev.args, status: 'running' }
          toolMap.set(id, entry)
          tools.push(entry)
        } else {
          entry.name = ev.name || entry.name
          entry.args = ev.args
        }
      } else if (ev.type === 'tool_result') {
        const id = ev.id || `res-${tools.length + 1}`
        let entry = toolMap.get(id)
        if (!entry) {
          entry = { key: id, id, name: ev.name || 'tool', status: ev.isError ? 'failed' : 'ok', response: ev.response }
          toolMap.set(id, entry)
          tools.push(entry)
        } else {
          entry.name = ev.name || entry.name
          entry.response = ev.response
          entry.status = ev.isError ? 'failed' : 'ok'
        }
      } else if (ev.type === 'text') {
        const artId = ev.artifactId || 'default'
        if (!artifacts.has(artId)) {
          artifacts.set(artId, '')
          artifactOrder.push(artId)
        }
        const prev = artifacts.get(artId) ?? ''
        artifacts.set(artId, ev.append ? prev + ev.text : ev.text)
      }
    }

    const streamedText = artifactOrder.map((id) => artifacts.get(id) ?? '').join('\n').trim()
    return { prompt, status, tools, streamedText }
  }, [events, promptText, running])

  useEffect(() => {
    if (!open || !stickBottom.current) return
    const el = bodyRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [open, events, error, running])

  const outside = (e: { clientX: number; clientY: number }) => {
    const r = dlg.current!.getBoundingClientRect()
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
  }

  const dismiss = () => (running ? onCancel() : onClose())
  const title = error ? 'Generation failed' : mode === 'refine' ? 'Refining draft…' : 'Generating agent…'
  const okCount = view.tools.filter((t) => t.status === 'ok').length
  const badCount = view.tools.filter((t) => t.status === 'failed').length
  const runningTool = view.tools.find((t) => t.status === 'running')

  const toolSummary = runningTool
    ? `Calling ${runningTool.name}…${okCount || badCount ? ` · ${okCount} finished${badCount ? ` · ${badCount} failed` : ''}` : ''}`
    : `Used ${view.tools.length} tool${view.tools.length === 1 ? '' : 's'}${badCount ? ` · ${okCount} finished · ${badCount} failed` : ''}`

  return (
    <dialog
      ref={dlg}
      className="card-dialog gen-feed-dialog"
      aria-labelledby="gen-feed-title"
      onCancel={(e) => {
        e.preventDefault()
        dismiss()
      }}
      onPointerDown={(e) => (pressedOutside.current = outside(e))}
      onClick={(e) => {
        if (pressedOutside.current && outside(e)) dismiss()
      }}
    >
      <div className="card-dialog-head">
        <div className="card-dialog-titles">
          <span className="eyebrow gen-feed-head-meta">
            {running
              ? <span className="toolrun-spin" aria-hidden="true" />
              : error
                ? <span className="dot dot-bad" aria-hidden="true" />
                : <span className="dot dot-ok" aria-hidden="true" />}
            <span>{titlerAgent || 'Agent generator'}</span>
          </span>
          <h2 id="gen-feed-title" className="card-dialog-title">{title}</h2>
        </div>
        <button
          type="button"
          className="icon-btn"
          aria-label={running ? 'Cancel generation' : 'Close generator feed'}
          onClick={dismiss}
        >
          <Cross size={22} />
        </button>
      </div>

      {open && (
        <div
          ref={bodyRef}
          className="card-dialog-body gen-feed-body"
          onScroll={(e) => {
            const el = e.currentTarget
            stickBottom.current = el.scrollHeight - (el.scrollTop + el.clientHeight) < 80
          }}
        >
          {view.prompt && (
            <div className="bubble bubble-user">
              <p className="gen-feed-prompt">{view.prompt}</p>
            </div>
          )}

          {view.status && (
            <p className="gen-feed-status" role="status" aria-live="polite">
              {view.status}
            </p>
          )}

          {view.tools.length > 0 && (
            <details className={runningTool ? 'toolrun live' : 'toolrun'} open>
              <summary>
                {runningTool ? <span className="toolrun-spin" aria-hidden="true" /> : null}
                <span className="toolrun-line">{toolSummary}</span>
              </summary>
              <ul className="toolrun-list" aria-label="Generator tool calls">
                {view.tools.map((tool) => (
                  <li key={tool.key}>
                    <details className="tool">
                      <summary>
                        <span
                          className={
                            tool.status === 'running'
                              ? 'toolrun-spin'
                              : tool.status === 'failed'
                                ? 'dot dot-bad'
                                : 'dot dot-ok'
                          }
                          aria-label={tool.status === 'running' ? 'Running' : tool.status === 'failed' ? 'Failed' : 'Finished'}
                        />
                        <span className="mono">{tool.name}</span>
                      </summary>
                      {tool.args !== undefined && (
                        <pre className="gen-feed-pre">{formatJson(tool.args)}</pre>
                      )}
                      {tool.response !== undefined && (
                        <pre className="gen-feed-pre tool-result">{formatJson(tool.response)}</pre>
                      )}
                    </details>
                  </li>
                ))}
              </ul>
            </details>
          )}

          {view.streamedText && (
            <div className="bubble bubble-agent gen-feed-stream">
              <pre className="gen-feed-pre">{view.streamedText}</pre>
            </div>
          )}

          {running && (
            <div className="typing" role="status" aria-label="The generator agent is working">
              <span /><span /><span />
            </div>
          )}

          {error && (
            <div className="gen-feed-error" role="alert">
              <p className="error">{error}</p>
              <div className="gen-feed-actions">
                <button type="button" className="btn" onClick={onClose}>Close</button>
                <button type="button" className="btn btn-ink" onClick={onRetry}>Try again</button>
              </div>
            </div>
          )}
        </div>
      )}

      {open && running && (
        <div className="gen-feed-foot">
          <button type="button" className="btn btn-block" onClick={onCancel}>
            Cancel
          </button>
        </div>
      )}
    </dialog>
  )
}
