// Chat titles: how the titler's reply becomes a session name, and what it is asked. npm run titles:check (also
// part of `make test`). Exits non-zero on a failure.
import { cleanTitle, titlePrompt } from '../src/pages/chats/titleText'
import type { ConversationMessage } from '../src/kagent/conversation/types'
let fails = 0
const ok = (c: boolean, what: string, got?: unknown) => { console.log(`${c ? 'PASS' : 'FAIL'} ${what}${c ? '' : ` (got ${JSON.stringify(got)})`}`); if (!c) fails++ }
// kagent's session name pattern (sessions.proto), and its 200-character limit.
const NAME = /^(?:$|[^\p{Z}\p{Cc}](?:[^\p{Cc}]*[^\p{Z}\p{Cc}])?)$/u
const valid = (s: string) => NAME.test(s) && s.length <= 200

const cases: [string, string, string][] = [
  ['Pod restarts in default', 'Pod restarts in default', 'a plain title is kept'],
  ['"Pod restarts in default."', 'Pod restarts in default', 'quotes and a full stop are stripped'],
  ['Title: **Pod restarts**\n\nHere is why…', 'Pod restarts', 'a Title: label, bold and the lines after the first go'],
  ['## “Release notes for Go 1.26”', 'Release notes for Go 1.26', 'a heading mark and curly quotes go'],
  ['\n\n  Checking k8s_get_pods output  \n', 'Checking k8s_get_pods output', 'leading blank lines go; single underscores stay'],
  ['one two three four five six seven eight nine ten eleven twelve', 'one two three four five six seven eight nine ten', 'at most 10 words'],
  ['Tabs\tand odd spaces\u0007here', 'Tabs and odd spaces here', 'control characters and odd spaces become single spaces'],
  ['""', '', 'nothing left is empty'],
  ['Why is CoreDNS failing?', 'Why is CoreDNS failing?', 'a question mark stays'],
]
for (const [raw, want, what] of cases) {
  const got = cleanTitle(raw)
  ok(got === want && valid(got), what, got)
}
const long = cleanTitle('x'.repeat(500))
ok(long.length === 200 && valid(long), 'a 500-character word is cut to 200', long.length)

let n = 0
const msg = (role: 'user' | 'agent', text: string): ConversationMessage =>
  ({ id: `m${n++}`, role, parts: [{ kind: 'text', text }], createdAt: '2026-12-08T00:00:00Z' })
const tool: ConversationMessage = { id: 't', role: 'agent', parts: [{ kind: 'data', dataKind: 'tool_call', data: { name: 'k8s_get_pods' } }], createdAt: '' }

ok(titlePrompt([msg('user', 'hello')], '') === undefined, 'no prompt before the agent has answered')
ok(titlePrompt([msg('user', 'hello'), tool], '') === undefined, 'a tool call alone is not an answer')

const chat = [1, 2, 3, 4, 5].flatMap((i) => [msg('user', `question ${i}`), tool, msg('agent', `answer ${i}`)])
const p = titlePrompt(chat, 'Old title')!
ok(!p.includes('question 2') && ['question 3', 'answer 3', 'question 5', 'answer 5'].every((s) => p.includes(s)), 'only the last 3 exchanges are sent', p)
ok(!p.includes('k8s_get_pods'), 'tool calls are not sent')
ok(p.includes('"Old title"') && p.includes('under 10 words'), 'the current title and the word limit are in the prompt')
ok(!titlePrompt(chat, '')!.includes('current title'), 'no current-title line for an untitled chat')

const huge = titlePrompt([msg('user', 'a'.repeat(5000)), msg('agent', 'b'.repeat(5000)), msg('user', 'c'.repeat(5000)), msg('agent', 'd'.repeat(5000))], '')!
ok(huge.length < 4500 && huge.includes('ccc') && huge.includes('ddd'), 'a long chat is cut to about 4 KB, keeping the newest exchange', huge.length)

if (fails) { console.log(`${fails} failed`); process.exit(1) }
console.log('all title checks passed')
