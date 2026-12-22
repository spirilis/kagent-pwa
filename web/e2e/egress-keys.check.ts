// The Secret keys of typed-in egress credentials, over several rules and destinations, and credential providers:
// npm run egress:check (also part of `make test`). Exits non-zero on a failure.
import {
  afterSave, manualKeys, newPolicyRequest, passthroughGrants, reloadedDraft, resourceFromDraft, savePolicy, secretSteps, secretWrite, specFromDraft, draftFromPolicy, draftIssues, emptyRule, LIMITS,
  type PolicyDraft, type RuleDraft,
} from '../src/pages/egress/egress'
let fails = 0
const ok = (c: boolean, what: string) => { console.log(`${c ? 'PASS' : 'FAIL'} ${what}`); if (!c) fails++ }
const rule = (header: string, over: Partial<RuleDraft> = {}): RuleDraft => ({ ...emptyRule(true), header, value: 'v', ...over })
const draft = (dests: [string, RuleDraft[]][]): PolicyDraft => ({ name: 'p', namespace: 'kagent', destinations: dests.map(([origin, rules], i) => ({ id: 1000 + i, origin, rules })) })

// Several rules on one destination, and several destinations: one key per rule.
const a1 = rule('Authorization'), a2 = rule('X-API-Key'), a3 = rule('X-Org')
const b1 = rule('Authorization'), c1 = rule('Authorization'), d1 = rule('Authorization')
const d = draft([['https://api.x.com', [a1, a2, a3]], ['https://api.x.com:8443', [b1]], ['http://api.x.com', [c1]], ['https://api.y.com', [d1]]])
const k = manualKeys(d)
ok(new Set(k.values()).size === 6, 'six typed-in rules over four destinations get six distinct keys')
ok(k.get(a1.id) === 'api.x.com.authorization' && k.get(a2.id) === 'api.x.com.x-api-key' && k.get(a3.id) === 'api.x.com.x-org', 'each rule of a destination has its own <host>.<header> key')
ok(k.get(b1.id) === 'api.x.com_8443.authorization' && k.get(c1.id) === 'http_api.x.com.authorization', 'port and http scheme are part of the key, so no -2 suffixes')
const spec = JSON.stringify(specFromDraft(d))
ok(['api.x.com.x-api-key', 'http_api.x.com.authorization'].every((x) => spec.includes(x)) && (spec.match(/p-userui-manual/g) ?? []).length === 6, 'every rule in the spec points at p-userui-manual and its own key')

// A policy made with a new agent: the server picks its name, so a typed-in rule names only its key.
const np = newPolicyRequest({ ...draft([['https://api.x.com', [a1, rule('X-Old', { credential: 'secret', secretName: 's', secretKey: 'k' })]]]), name: ' ' })
ok(np.name === '' && np.values['api.x.com.authorization'] === 'v' && JSON.stringify(np.destinations[0].rules?.map((r) => r.secretKeyRef)) === '[{"key":"api.x.com.authorization"},{"name":"s","key":"k"}]',
  'a policy made with an agent leaves the Secret of its typed-in values to the server')
const unnamed = { ...draft([['https://api.x.com', [a1]]]), name: '' }
ok(draftIssues(unnamed, true, true).count === 0 && draftIssues(unnamed, true).count > 0 && draftIssues({ ...unnamed, name: 'a.b' }, true, true).count === 1, 'only a policy made with an agent may have no name')

// Order bug: a stored rule later in the list keeps its key; a new rule earlier with the same base gets -2.
const fresh = rule('Authorization')
const stored = rule('authorization', { value: '', storedKey: 'api.x.com.authorization' })
const k2 = manualKeys(draft([['https://api.x.com', [fresh]], ['https://other.example', [stored]]]))
ok(k2.get(stored.id) === 'api.x.com.authorization' && k2.get(fresh.id) === 'api.x.com.authorization-2', 'a stored key is never taken by a newly typed value')

// Two rules reading the same stored key keep sharing it; retyping one moves only that one.
const s1 = rule('Authorization', { value: '', storedKey: 'shared' }), s2 = rule('X-Key', { value: '', storedKey: 'shared' })
const k3 = manualKeys(draft([['https://a.example', [s1, s2]]]))
ok(k3.get(s1.id) === 'shared' && k3.get(s2.id) === 'shared', 'rules sharing a stored key keep sharing it')

// Long keys stay within 253 characters, even with a suffix.
const long = 'x'.repeat(240)
const l1 = rule(long), l2 = rule(long)
const k4 = manualKeys(draft([['https://api.x.com', [l1]], ['https://api.x.com/', [l2]]]))
ok([...k4.values()].every((x) => x.length <= 253) && new Set(k4.values()).size === 2, 'long keys are cut to 253 including the -2 suffix, and stay distinct')

// More than 64 typed-in values is refused in the form.
const many = draft(Array.from({ length: 5 }, (_, i) => [`https://h${i}.example`, Array.from({ length: 14 }, (_, j) => rule(`X-H${j}`))] as [string, RuleDraft[]]))
ok(draftIssues(many).policy.some((p) => p.includes('64 typed-in values')), '70 typed-in rules: the form says at most 64')
ok(!draftIssues(d).policy.some((p) => p.includes('typed-in')), '6 typed-in rules: no complaint')
// Credential providers: loaded and written back as they were, in both forms, next to other kinds of rule.
const auth = { header: 'Authorization', prefix: 'token ', credentialProvider: { name: 'github-app.example.com', path: 'my-org/token' } }
const key = { header: 'X-Key', secretKeyRef: { name: 's', key: 'k' } }
const jwt = { header: 'X-Jwt', actorJwt: { audiences: ['a'] } }
const policy = (destinations: object[]) => draftFromPolicy({ metadata: { name: 'p', namespace: 'kagent' }, spec: { destinations } } as Parameters<typeof draftFromPolicy>[0])
const same = (got: unknown, want: unknown, what: string) => ok(JSON.stringify(got) === JSON.stringify(want), `${what}: ${JSON.stringify(got)}`)
const both = policy([{ origin: 'https://a.example', rules: [auth, key, jwt] }])
same(specFromDraft(both).destinations, [{ origin: 'https://a.example', rules: [auth, key, jwt] }], 'a provider rule among others round-trips')
same(both.destinations[0].rules.map((r) => r.credential), ['provider', 'secret', 'jwt'], 'each rule loads as its own kind')
same(specFromDraft(policy([{ origin: 'https://a.example', authentication: auth }])).destinations, [{ origin: 'https://a.example', rules: [auth] }], 'a provider in the deprecated authentication is written back as rules')

// Accepted and refused as kagent's CRD does.
for (const [name, path, want] of [
  ['github-app.example.com', 'my-org/token', ''], ['vault', 't', ''], ['notkagent.dev', 'a.b/c_d/e-f', ''],
  ['', 'token', 'Enter the provider name'], ['vault.example.com', '', 'Enter the provider path'],
  ['k8s.io', 'default/s/k', 'reserved'], ['kagent.dev', 't', 'reserved'], ['caller-token.kagent.dev', 't', 'reserved'],
  ['vault.example.com:8443', 't', 'lowercase DNS name'], ['Vault.example.com', 't', 'lowercase DNS name'], ['x.'.repeat(127) + 'x', 't', 'lowercase DNS name'],
  ['vault.example.com', '/token', 'parts split by a slash'], ['vault.example.com', 'token/', 'parts split by a slash'],
  ['vault.example.com', '../other/token', 'parts split by a slash'], ['vault.example.com', 'a/%2e%2e/b', 'parts split by a slash'], ['vault.example.com', 'x'.repeat(513), 'parts split by a slash'],
] as const) {
  const bad = draftIssues(draft([['https://a.example', [rule('Authorization', { credential: 'provider', value: '', providerName: name, providerPath: path })]]]), false)
  const said = Object.values(bad.rules).flat().join(' ')
  ok(want ? bad.count === 1 && said.includes(want) : bad.count === 0, `provider ${name.slice(0, 30)} ${path.slice(0, 20)}: ${said || 'accepted'}`)
}
const wild = draftIssues(draft([['https://*.example.com', [rule('Authorization', { credential: 'provider', value: '', providerName: 'vault.example.com', providerPath: 't' })]]]), false)
ok(Object.values(wild.destinations).flat().some((x) => x.includes('wildcard')), 'a provider rule on a wildcard origin is refused')

type CR = Parameters<typeof draftFromPolicy>[0]
// TLS passthrough: not edited here, kept by a save, and counted toward the 64 destinations.
{
  const dests = (n: number) => Array.from({ length: n }, (_, i) => ({ origin: `https://d${i}.example` }))
  const tls = [{ hostnames: ['cache.example.com', '*.pinned.example.com'], ports: { numbers: [443, 8443] } }]
  const cr = (spec: object) => ({ metadata: { name: 'p', namespace: 'kagent' }, spec }) as CR
  const said = (p: CR, d = draftFromPolicy(p)) => draftIssues(d, false, false, passthroughGrants(p).length).policy.join(' ')
  const mixed = cr({ destinations: dests(1), tlsPassthrough: tls })
  const only = cr({ tlsPassthrough: tls })
  same(passthroughGrants(only), ['cache.example.com:443', 'cache.example.com:8443', '*.pinned.example.com:443', '*.pinned.example.com:8443'], 'each hostname is granted on each port')
  same(passthroughGrants(cr({ destinations: dests(1) })), [], 'a policy without passthrough grants none')
  same(said(only), '', 'a policy with passthrough only can be saved')
  const none = { ...draftFromPolicy(mixed), destinations: [] }
  same(said(mixed, none), '', 'the last destination can go while something is passed through')
  same(resourceFromDraft(none, mixed).spec, { destinations: [], tlsPassthrough: tls }, 'the save that removes it keeps the passthrough')
  same(said(cr({ destinations: dests(1) }), none), 'Add at least one destination.', 'without passthrough a destination is still needed')
  same(said(cr({ destinations: dests(60), tlsPassthrough: tls })), '', '60 destinations and 4 passed through fit')
  same(said(cr({ destinations: dests(61), tlsPassthrough: tls })), 'Use at most 64 destinations, counting the 4 passed through.', '61 and 4 do not')
}

// ---------- what a save writes to the typed-in Secret ----------
const manualRef = (k: string, header: string) => ({ header, secretKeyRef: { name: 'p-userui-manual', key: k } })
const cr = (namespace: string, rules: object[]): CR => ({ metadata: { name: 'p', namespace }, spec: { destinations: [{ origin: 'https://api.x.com', rules }] } } as CR)
const said = (f: () => unknown) => { try { f(); return '' } catch (e) { return String(e) } }

// Rules that share a stored key: the key is sent once (the server refuses a key listed twice).
const sharedCR = cr('kagent', [manualRef('shared', 'Authorization'), manualRef('shared', 'X-Key')])
const sharedWrite = secretWrite(draftFromPolicy(sharedCR), sharedCR, 'kagent')
same(sharedWrite, { keys: ['shared'], values: {} }, 'two rules on one stored key send the key once')
const typedWrite = secretWrite(d, undefined, 'kagent')
ok(typedWrite?.keys.length === 6 && new Set(typedWrite.keys).size === 6 && Object.keys(typedWrite.values).length === 6, 'six typed rules send six keys and six values')
same(secretWrite(draft([['https://a.example', [rule('X-Key', { credential: 'secret', value: '', secretName: 's', secretKey: 'k' })]]]), undefined, 'kagent'), null, 'no typed-in rule, now or before: nothing is written')
const emptied = secretWrite(draft([['https://api.x.com', [rule('X-Key', { credential: 'secret', value: '', secretName: 's', secretKey: 'k' })]]]), sharedCR, 'kagent')
same(emptied, { keys: [], values: {} }, 'the last typed-in rule removed: the Secret is emptied')

// A policy of another namespace: this namespace's Secret of the same policy name is not touched.
const theirs = cr('team-b', [manualRef('api.x.com.authorization', 'Authorization')])
same(secretWrite(draftFromPolicy(theirs), theirs, 'kagent'), null, "another namespace's policy with typed-in rules writes no Secret here")
const theirsGone = { ...draftFromPolicy(theirs), destinations: [{ id: 1, origin: 'https://api.x.com', rules: [] }] }
same(secretWrite(theirsGone, theirs, 'kagent'), null, "removing its typed-in rule does not empty this namespace's Secret")
const theirsTyped = draftFromPolicy(theirs)
theirsTyped.destinations[0].rules[0].value = 'new'
ok(said(() => secretWrite(theirsTyped, theirs, 'kagent')).includes('only for policies in kagent'), 'a value typed into it is refused, not dropped')

// A rule switched away from "Enter value" and saved forgets its key, so switching it back cannot read the value
// of the rule that has the key now.
{
  const K = 'api.x.com.authorization'
  const start = draftFromPolicy(cr('kagent', [manualRef(K, 'Authorization')]))
  const A = start.destinations[0].rules[0]
  const B = rule('Authorization')
  const edited: PolicyDraft = { ...start, destinations: [{ ...start.destinations[0], rules: [{ ...A, header: 'X-Other', credential: 'secret', secretName: 's', secretKey: 'k' }, B] }] }
  ok(manualKeys(edited).get(B.id) === K, 'the new typed-in rule takes the key the switched rule left')
  const saved = afterSave(edited)
  ok(saved.destinations[0].rules[0].storedKey === '' && saved.destinations[0].rules[1].storedKey === K && saved.destinations[0].rules[1].value === '', 'after the save only the typed-in rule remembers the key')
  const back: PolicyDraft = { ...saved, destinations: [{ ...saved.destinations[0], rules: [{ ...saved.destinations[0].rules[0], credential: 'manual' }, saved.destinations[0].rules[1]] }] }
  const kb = manualKeys(back)
  ok(kb.get(A.id) !== K && kb.get(B.id) === K && new Set(kb.values()).size === 2, `switched back, the first rule gets a key of its own: ${[...kb.values()]}`)
  ok(Object.values(draftIssues(back, false).rules).flat().includes('Enter the value.'), 'and is asked for its value')
}

// An existing policy: the keys its new rules drop stay in the Secret until the policy update has succeeded.
{
  const s = (keys: string[], stored: string[]) => JSON.stringify(secretSteps(keys, stored))
  ok(s(['a', 'b'], ['a', 'old']) === '{"first":["a","b","old"],"after":["a","b"]}', `a dropped key is kept by the write before the update and removed by one after it: ${s(['a', 'b'], ['a', 'old'])}`)
  ok(s([], ['old']) === '{"first":["old"],"after":[]}', 'also when no typed-in rule is left')
  ok(s(['a', 'b'], ['a']) === '{"first":["a","b"],"after":null}' && s(['a'], []) === '{"first":["a"],"after":null}', 'nothing dropped: one write, as before')
  const many = Array.from({ length: LIMITS.typedValues }, (_, i) => `k${i}`)
  ok(secretSteps(many, ['old']).after === null && secretSteps(many, ['old']).first.length === LIMITS.typedValues && secretSteps(many.slice(1), ['old']).after !== null,
    'more keys than a Secret may hold: the old ones go first, as before')
}

// A value typed into a rule that was then switched to another kind is not written, and a save takes it off the
// form: left there, switching the rule back later would send it.
{
  const switched = rule('Authorization', { value: 'typed-then-switched', credential: 'secret', secretName: 's', secretKey: 'k' })
  const d2 = draft([['https://api.x.com', [switched]]])
  ok(secretWrite(d2, undefined, 'kagent') === null && !JSON.stringify(specFromDraft(d2)).includes('typed-then-switched'), 'a value left on a rule of another kind is in neither the Secret write nor the spec')
  const kept = afterSave(d2).destinations[0].rules[0]
  ok(kept.value === '' && kept.credential === 'secret' && kept.secretName === 's', `and the save clears it from the form: ${JSON.stringify(kept.value)}`)
}

// A newer copy of the policy replaces the form only while nothing in it is unsaved; a value typed over a stored
// one leaves the spec as it was, and still counts.
{
  // The stored key is the one a newly typed value would get, as it is for any rule made in the form.
  const storedCR = cr('kagent', [manualRef('api.x.com.authorization', 'Authorization'), manualRef('api.x.com.x-key', 'X-Key')])
  const base = draftFromPolicy(storedCR)
  const next = draftFromPolicy(storedCR)
  ok(reloadedDraft(base, base, next) === next, 'an untouched form takes the newer copy')
  const typed: PolicyDraft = { ...base, destinations: [{ ...base.destinations[0], rules: [{ ...base.destinations[0].rules[0], value: 'replacement' }, base.destinations[0].rules[1]] }] }
  ok(JSON.stringify(specFromDraft(typed)) === JSON.stringify(specFromDraft(base)) && reloadedDraft(typed, base, next) === typed, 'a typed replacement value survives a newer copy')
  const changed: PolicyDraft = { ...base, destinations: [{ ...base.destinations[0], origin: 'https://api.y.com' }] }
  ok(reloadedDraft(changed, base, next) === changed, 'an edited form survives a newer copy')
}

// A typed value: no control character at all (the egress gateway refuses one, tab included).
for (const [value, bad] of [['a\tb', true], ['a\x7fb', true], ['a\nb', true], ['a\x00b', true], ['a\x1fb', true], ['Bearer abc def/+=~é', false]] as const) {
  const got = Object.values(draftIssues(draft([['https://a.example', [rule('Authorization', { value })]]]), false).rules).flat().join(' ')
  ok(bad ? got.includes('control characters') : got === '', `value ${JSON.stringify(value)}: ${got || 'accepted'}`)
}

// A policy name may have dots (kagent takes a DNS subdomain); with typed-in values its Secret's name must fit.
ok(draftIssues({ ...unnamed, name: 'api.github' }, true).count === 0, 'a dotted policy name with a typed-in value is accepted')
ok(LIMITS.typedPolicyName === 239, `a policy with typed-in values has a name of at most 239 characters (${LIMITS.typedPolicyName})`)
const named = (n: number, rules: RuleDraft[]) => draftIssues({ ...draft([['https://a.example', rules]]), name: 'a'.repeat(n) }, false).policy.join(' ')
ok(named(239, [rule('Authorization')]) === '' && named(240, [rule('Authorization')]).includes('at most 239'), 'the 240th character is refused with a typed-in value')
ok(named(250, [rule('X-Key', { credential: 'secret', value: '', secretName: 's', secretKey: 'k' })]) === '', 'and allowed without one')

// The save of an existing policy, with the server stood in for: the Secret's keys are read, the write before the
// policy update keeps the key the new rules drop, and only an update that succeeded is followed by its removal.
{
  Object.assign(globalThis, { window: globalThis, localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } })
  const OLD = 'api.x.com.authorization'
  const start = draftFromPolicy(cr('kagent', [manualRef(OLD, 'Authorization')]))
  // The stored rule goes; a new one, with another header, is typed in.
  const edited: PolicyDraft = { ...start, destinations: [{ ...start.destinations[0], rules: [rule('X-New')] }] }
  const NEW = manualKeys(edited).get(edited.destinations[0].rules[0].id)!
  const run = async (updateWorks: boolean) => {
    const calls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input), method = init?.method ?? (input instanceof Request ? input.method : 'GET')
      if (url.includes('/api/v1/egress-secrets/')) {
        if (method === 'GET') {
          calls.push('GET')
          return new Response(JSON.stringify({ name: 'p-userui-manual', namespace: 'kagent', exists: true, keys: [OLD] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        const body = JSON.parse(String(init?.body)) as { keys: string[]; values: Record<string, string> }
        calls.push(`PUT ${body.keys.join('+')} values:${Object.keys(body.values).join('+')}`)
        return new Response(JSON.stringify({ name: 'p-userui-manual', namespace: 'kagent', exists: true, keys: body.keys }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      calls.push('UPDATE')
      const headers = { 'Content-Type': 'application/grpc-web+proto' }
      // As the proxy answers a refusal: trailers only. Or one empty message and an OK trailer.
      if (!updateWorks) return new Response(null, { status: 200, headers: { ...headers, 'Grpc-Status': '10', 'Grpc-Message': 'the%20policy%20changed' } })
      const trailer = new TextEncoder().encode('grpc-status: 0\r\n')
      return new Response(new Uint8Array([0, 0, 0, 0, 0, 0x80, 0, 0, 0, trailer.length, ...trailer]), { status: 200, headers })
    }) as typeof fetch
    const result = await savePolicy(edited, 'kagent', cr('kagent', [manualRef(OLD, 'Authorization')])).then(() => 'saved', (e) => `failed: ${e instanceof Error ? e.message : e}`)
    return `${result} | ${calls.join(' | ')}`
  }
  const refused = await run(false)
  ok(refused === `failed: [aborted] the policy changed | GET | PUT ${NEW}+${OLD} values:${NEW} | UPDATE`, `a refused update leaves the Secret the key the policy still points at, and nothing is removed: ${refused}`)
  const saved = await run(true)
  ok(saved === `saved | GET | PUT ${NEW}+${OLD} values:${NEW} | UPDATE | PUT ${NEW} values:`, `an update that worked is followed by the removal: ${saved}`)
}
process.exit(fails ? 1 : 0)
