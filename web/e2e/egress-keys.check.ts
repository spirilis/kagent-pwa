// The Secret keys of typed-in egress credentials, over several rules and destinations: npm run egress:check
// (also part of `make test`). Exits non-zero on a failure.
import { manualKeys, specFromDraft, draftIssues, emptyRule, type PolicyDraft, type RuleDraft } from '../src/pages/egress/egress'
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
process.exit(fails ? 1 : 0)
