// How the chat lays out a transcript (bubbles and tool runs). npm run transcript:check (also part of `make test`).
import type { ConversationMessage, ConversationPart } from '../src/kagent/conversation/types'
import { isThoughtSignature, layoutTranscript } from '../src/pages/chats/toolActivity'

let fails = 0
const ok = (c: boolean, what: string) => { console.log(`${c ? 'PASS' : 'FAIL'} ${what}`); if (!c) fails++ }

const msg = (id: string, role: 'user' | 'agent', ...parts: ConversationPart[]): ConversationMessage =>
  ({ id, role, parts, createdAt: '2026-12-20T12:00:00Z' }) as unknown as ConversationMessage
const text = (t: string): ConversationPart => ({ kind: 'text', text: t })
const unknown = (data: Record<string, unknown>): ConversationPart => ({ kind: 'data', dataKind: 'unknown', data })
const sig = unknown({ thoughtSignature: 'EthpCtVpAVjVB3t7HoAcgeRJ3IDs3kk8Vwal7gAOoDb20P6s==' })
const call = (id: string): ConversationPart => ({ kind: 'data', dataKind: 'tool_call', data: { id, name: 'search', args: {} } })
const result = (id: string): ConversationPart => ({ kind: 'data', dataKind: 'tool_result', data: { id, name: 'search', response: {} } })
const bubbles = (items: ReturnType<typeof layoutTranscript>) => items.filter((it) => it.kind === 'bubble')

ok(isThoughtSignature(sig), 'a bare thought signature is one')
ok(isThoughtSignature(unknown({ thought: true, thoughtSignature: 'abc' })), 'so is one that closes a thought')
ok(!isThoughtSignature(unknown({ thoughtSignature: 'abc', text: 'hi' })), 'not with anything else in it')
ok(!isThoughtSignature(unknown({ thoughtSignature: 42 })), 'not when the signature is not a string')
ok(!isThoughtSignature(unknown({ answer: 'x' })), 'other structured data is not')
ok(!isThoughtSignature({ kind: 'data', dataKind: 'tool_result', data: { thoughtSignature: 'abc' } }), 'a tool result is not')

{
  const items = layoutTranscript([msg('u', 'user', text('hi')), msg('a', 'agent', text('Hello.'), sig)])
  const last = bubbles(items).at(-1)
  ok(items.length === 2 && last?.kind === 'bubble' && last.message.parts.length === 1 && last.message.parts[0].kind === 'text',
    'the signature after an answer is not drawn')
}
{
  const items = layoutTranscript([msg('u', 'user', text('hi')), msg('a', 'agent', sig)])
  ok(items.length === 1, 'a message with only a signature leaves no empty bubble')
}
{
  const items = layoutTranscript([msg('a', 'agent', call('1')), msg('b', 'agent', sig), msg('c', 'agent', result('1'), call('2'))])
  const runs = items.filter((it) => it.kind === 'tools')
  ok(runs.length === 1 && runs[0].kind === 'tools' && runs[0].calls.length === 2, 'a signature does not split a tool run')
}
{
  const items = layoutTranscript([msg('a', 'agent', text('Here:'), unknown({ answer: 42 }))])
  const b = bubbles(items)[0]
  ok(b?.kind === 'bubble' && b.message.parts.length === 2, 'other structured data is still drawn')
}

if (fails) { console.error(`${fails} failed`); process.exit(1) }
console.log('all passed')
