// The transcript as the chat draws it: prose bubbles, and in between them one block per run of tool activity
// (kagent sends each call and each result as its own message; the chat shows them as a single line that
// updates in place). Pure functions, so the grouping is testable without a browser.
import type { ConversationDataPart, ConversationMessage, ConversationPart } from '../../kagent/conversation/types'

export type ToolStatus = 'running' | 'ok' | 'failed'

export interface ToolCall {
  id: string
  name: string
  args?: unknown
  /** The result part, once it has come. */
  result?: ConversationDataPart
  status: ToolStatus
  /** When the call was made (its message's time), in ms. */
  startedAt?: number
}

export type TranscriptItem =
  | { kind: 'bubble'; key: string; message: ConversationMessage }
  | { kind: 'tools'; key: string; calls: ToolCall[] }

const TOOL_KINDS = new Set(['tool_call', 'tool_result', 'tool_not_run'])
const isToolPart = (p: ConversationPart): p is ConversationDataPart => p.kind === 'data' && TOOL_KINDS.has(p.dataKind)
const str = (v: unknown) => (typeof v === 'string' ? v : '')

/** The part Gemini ends a turn with: no text, only its thought signature (an opaque token the model wants back
 * on its next call; with `thought` when it closes reasoning). kagent's own runtime passes it on as an untyped data
 * part (go/adk, through ADK's ToA2APart fallback), so chats with Gemini agents keep one. A reader has no use for it. */
export const isThoughtSignature = (p: ConversationPart) =>
  p.kind === 'data' && p.dataKind === 'unknown' && typeof p.data.thoughtSignature === 'string'
  && Object.keys(p.data).every((k) => k === 'thoughtSignature' || k === 'thought')

/** Whether a result reports a failure: kagent's runtimes mark one with `isError` beside an `error` message
 * (go/adk toolFailure, harness/runtime/a2a); a call a person rejected did not run. */
export function failed(result: ConversationDataPart): boolean {
  if (result.dataKind === 'tool_not_run') return true
  const r = result.data.response
  if (typeof r !== 'object' || r === null || Array.isArray(r)) return false
  const o = r as Record<string, unknown>
  return o.isError === true || typeof o.error === 'string'
}

/** Splits the messages into bubbles (their non-tool parts) and tool runs. A run continues across messages
 * until something else is shown (prose, a file, a decision record). Results find their call by id anywhere in
 * the transcript, so a call that waited for approval is finished in the block that showed it. */
export function layoutTranscript(messages: readonly ConversationMessage[]): TranscriptItem[] {
  const results = new Map<string, ConversationDataPart>()
  const called = new Set<string>()
  for (const m of messages) {
    for (const p of m.parts) {
      if (!isToolPart(p)) continue
      const id = str(p.data.id)
      if (p.dataKind === 'tool_call') called.add(id)
      else if (id) results.set(id, p)
    }
  }

  const items: TranscriptItem[] = []
  let run: Extract<TranscriptItem, { kind: 'tools' }> | undefined
  for (const m of messages) {
    let prose: ConversationPart[] = []
    let start = 0
    const flush = (end: number) => {
      if (prose.length) items.push({ kind: 'bubble', key: `${m.id}:${start}`, message: { ...m, parts: prose } })
      prose = []
      start = end
    }
    m.parts.forEach((p, i) => {
      if (!isToolPart(p)) {
        if ((p.kind === 'text' && !p.text.trim()) || isThoughtSignature(p)) return
        if (!prose.length) start = i
        prose.push(p)
        run = undefined
        return
      }
      flush(i)
      const id = str(p.data.id)
      let call: ToolCall | undefined
      if (p.dataKind === 'tool_call') {
        const result = results.get(id)
        const at = Date.parse(m.createdAt)
        call = { id: id || `${m.id}:${i}`, name: str(p.data.name) || 'tool', args: p.data.args, result,
          status: result ? (failed(result) ? 'failed' : 'ok') : 'running', startedAt: Number.isNaN(at) ? undefined : at }
      } else if (!id || !called.has(id)) {
        // A result whose call is not in the transcript stands for both.
        call = { id: id || `${m.id}:${i}`, name: str(p.data.name) || 'tool', result: p, status: failed(p) ? 'failed' : 'ok' }
      }
      if (!call) return
      if (!run) {
        run = { kind: 'tools', key: `${m.id}:${i}`, calls: [] }
        items.push(run)
      }
      run.calls.push(call)
    })
    flush(m.parts.length)
  }
  return items
}

/** The counts the status line shows. Calls still running when the turn is over count as failed. */
export function tally(calls: readonly ToolCall[], live: boolean) {
  const ok = calls.filter((c) => c.status === 'ok').length
  const bad = calls.filter((c) => c.status === 'failed' || (!live && c.status === 'running')).length
  return { total: calls.length, ok, bad, running: live ? calls.filter((c) => c.status === 'running') : [] }
}

/** A running call's time shows once it has run this long. */
export const SHOW_ELAPSED_MS = 20_000

/** "45s", "6m 53s", "1h 02m". */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}
