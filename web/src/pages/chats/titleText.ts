// The words of a chat title: what the titler agent is asked, and how its reply becomes a session name. No
// browser or React imports, so `npm run titles:check` runs it under Node.
import type { ConversationMessage } from '../../kagent/conversation/types'

/** Titles are under this many words. */
export const MAX_WORDS = 10
/** kagent's limit on a session name. */
const MAX_CHARS = 200
/** How many of the latest exchanges (a message and its answer) are sent. */
const EXCHANGES = 3
/** Each message is cut to this many characters, and the whole excerpt to EXCERPT_CHARS. */
const MESSAGE_CHARS = 800
const EXCERPT_CHARS = 4000

/** The model's reply as a session name: its first line without markdown, quotes, a "Title:" label or a final
 * full stop, at most MAX_WORDS words and 200 characters, with no control characters and no space at either
 * end (kagent's name pattern). Empty when nothing is left. */
export function cleanTitle(raw: string): string {
  let t = raw.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? ''
  for (let prev = ''; prev !== t;) {
    prev = t
    t = t.replace(/^(?:#+|[-*>]\s|title\s*:)\s*/i, '').replace(/\*\*|__|[*`]/g, '')
      .replace(/^["'“”‘’«»]+|["'“”‘’«»]+$/g, '').trim()
  }
  t = t.replace(/\p{Cc}/gu, ' ').replace(/[\s\p{Z}]+/gu, ' ').trim()
  t = t.split(' ').slice(0, MAX_WORDS).join(' ').replace(/[.,;:]+$/, '')
  if (t.length > MAX_CHARS) t = t.slice(0, MAX_CHARS)
  return t.replace(/^[\s\p{Z}]+|[\s\p{Z}]+$/gu, '')
}

export const textOf = (m: ConversationMessage) =>
  m.parts.flatMap((p) => (p.kind === 'text' ? [p.text] : [])).join('\n').trim()

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** What the titler is asked: the chat's last EXCHANGES exchanges (text only) and its current title. Undefined
 * while the agent has said nothing yet, since there is nothing to title. */
export function titlePrompt(messages: ConversationMessage[], current: string): string | undefined {
  const said = messages.map((m) => ({ role: m.role, text: textOf(m) })).filter((m) => m.text)
  if (!said.some((m) => m.role === 'agent')) return undefined
  const users = said.flatMap((m, i) => (m.role === 'user' ? [i] : []))
  const from = users.length > EXCHANGES ? users[users.length - EXCHANGES] : 0
  const lines = said.slice(from).map((m) => `${m.role === 'user' ? 'User' : 'Agent'}: ${cut(m.text, MESSAGE_CHARS)}`)
  // Over budget, the oldest go first; the newest exchange always stays.
  while (lines.length > 2 && lines.join('\n\n').length > EXCERPT_CHARS) lines.shift()
  return [
    `Title this chat in under ${MAX_WORDS} words. Reply with the title only: one line, no quotes, no full stop.`,
    ...(current ? [`Its current title is "${current}". Keep it if it still fits; change it if the chat moved on.`] : []),
    '',
    '<chat>',
    cut(lines.join('\n\n'), EXCERPT_CHARS),
    '</chat>',
  ].join('\n')
}
