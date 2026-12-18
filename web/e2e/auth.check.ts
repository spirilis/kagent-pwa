// Sign-in state under 401s: what authorizedFetch does with a refused token, with the browser's fetch, storage
// and clock stood in for. npm run auth:check (also part of `make test`). The browser smoke signs in with a
// local user, so these are the only checks of the OAuth refresh paths.
let fails = 0
const ok = (c: boolean, what: string) => { console.log(`${c ? 'PASS' : 'FAIL'} ${what}`); if (!c) fails++ }

const store = new Map<string, string>()
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  },
})
const { authorizedFetch, loadCredentials, saveCredentials, clearCredentials, setSignedOutHandler, oauthTimes } = await import('../src/auth')
const { duration } = await import('../src/components/duration')

let signedOut = 0
setSignedOutHandler(() => { signedOut++ })

type Seen = { url: string; bearer: string | null }
let seen: Seen[] = []
let tokenCalls = 0
/** api: answers a request to the app by its bearer token. token: answers POST /token. */
function stand(api: (bearer: string | null) => number, token: () => Response = () => new Response('{}', { status: 500 })) {
  seen = []
  tokenCalls = 0
  signedOut = 0
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === '/token') {
      tokenCalls++
      return token()
    }
    const bearer = new Headers(init?.headers).get('Authorization')?.replace(/^Bearer /, '') ?? null
    seen.push({ url, bearer })
    return new Response(null, { status: api(bearer) })
  }) as typeof fetch
}
const HOUR = 3_600_000
// `session` names the sign-in, as finishOAuth and localLogin set it. Left out: credentials an earlier version stored.
const oauth = (access: string, refresh: string, expiresIn = HOUR, session?: string) => saveCredentials({ kind: 'oauth', clientId: 'ui', access, refresh, expiresAt: Date.now() + expiresIn, session })
const local = (token: string, session?: string) => saveCredentials({ kind: 'local', token, expiresAt: Date.now() + HOUR, session })
const session = () => loadCredentials()?.session
const issued = (access: string, refresh: string) => () => new Response(JSON.stringify({ access_token: access, refresh_token: refresh, expires_in: 3600 }), { status: 200 })
const access = () => { const c = loadCredentials(); return c?.kind === 'oauth' ? `${c.access}/${c.refresh}` : c?.kind === 'local' ? c.token : null }
const bearers = () => seen.map((s) => s.bearer).join(',')

// ---------- OAuth, as before ----------

// A 401 on the stored token: one refresh, then the request again with the new token.
oauth('T0', 'R0')
stand((b) => (b === 'T1' ? 200 : 401), issued('T1', 'R1'))
let res = await authorizedFetch('/api/x')
ok(res.status === 200 && tokenCalls === 1 && bearers() === 'T0,T1' && access() === 'T1/R1' && signedOut === 0, `a refused token is refreshed once and the request sent again: ${res.status} ${bearers()} ${access()}`)

// The server refuses the refresh token: signed out.
oauth('T0', 'R0')
stand(() => 401, () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }))
res = await authorizedFetch('/api/x')
ok(res.status === 401 && tokenCalls === 1 && signedOut === 1 && access() === null, `a refused refresh ends the session: ${res.status} out=${signedOut} ${access()}`)

// The refresh gets no verdict (the sign-in store is down): 503, and the sign-in stays.
oauth('T0', 'R0')
stand(() => 401, () => new Response('{}', { status: 503 }))
res = await authorizedFetch('/api/x')
ok(res.status === 503 && signedOut === 0 && access() === 'T0/R0', `a refresh without a verdict answers 503 and keeps the sign-in: ${res.status} ${access()}`)
// api.ts takes its message from a problem only when the body has a code: without one the page said "503 ".
const outage = await res.json() as { code?: string; detail?: string }
ok(!!outage.code && outage.detail === 'Try again in a moment.', `that 503 is a problem with a code and a sentence to show: ${JSON.stringify(outage)}`)

// A token about to expire is refreshed before the request goes out.
oauth('T0', 'R0', 10_000)
stand((b) => (b === 'T1' ? 200 : 401), issued('T1', 'R1'))
res = await authorizedFetch('/api/x')
ok(res.status === 200 && tokenCalls === 1 && bearers() === 'T1' && access() === 'T1/R1', `a token near its end is refreshed first: ${res.status} ${bearers()}`)

// The new token is refused too: signed out, after one refresh and one retry.
oauth('T0', 'R0')
stand(() => 401, issued('T1', 'R1'))
res = await authorizedFetch('/api/x')
ok(res.status === 401 && tokenCalls === 1 && bearers() === 'T0,T1' && signedOut === 1 && access() === null, `a second 401 ends the session: ${bearers()} out=${signedOut}`)

// ---------- OAuth: another tab refreshed while this request was out ----------
// Its 401 is for T0. By the time it arrives the stored token is T1: that one is used, and the refresh token
// (which rotates) is not spent again.
oauth('T0', 'R0')
stand((b) => {
  if (b === 'T0') { oauth('T1', 'R1'); return 401 }
  return b === 'T1' ? 200 : 401
}, issued('T2', 'R2'))
res = await authorizedFetch('/api/x')
ok(res.status === 200 && tokenCalls === 0 && bearers() === 'T0,T1' && access() === 'T1/R1', `a token another tab already refreshed is used, with no second refresh: ${res.status} token calls=${tokenCalls} ${bearers()} ${access()}`)

// ---------- local sign-in ----------

// A refused local token ends the session.
clearCredentials()
local('L0')
stand(() => 401)
res = await authorizedFetch('/api/x')
ok(res.status === 401 && signedOut === 1 && access() === null && bearers() === 'L0', `a refused local token ends the session: out=${signedOut}`)

// Signed out, with a request still out (the titler's poll); its 401 arrives after someone has signed in. It
// must not end that sign-in, and the old request must not go out again under it.
clearCredentials()
stand((b) => {
  if (b === null) { local('L1'); return 401 }
  return 200
})
res = await authorizedFetch('/api/v1/titles?chat=a')
ok(res.status === 401 && signedOut === 0 && access() === 'L1' && bearers() === '', `a 401 for a request sent without a token leaves a sign-in made meanwhile alone: ${res.status} out=${signedOut} ${access()} sent=[${bearers()}]`)

// The same with a token: sent under one local session, answered when another is stored.
clearCredentials()
local('L0')
stand((b) => {
  if (b === 'L0') { local('L1'); return 401 }
  return 200
})
res = await authorizedFetch('/api/x')
ok(res.status === 401 && signedOut === 0 && access() === 'L1' && bearers() === 'L0', `a 401 for an earlier local token leaves the new one alone: out=${signedOut} ${access()} ${bearers()}`)

// Signed out while an OAuth request was out: nothing to refresh, nobody to sign out.
oauth('T0', 'R0')
stand((b) => { if (b === 'T0') clearCredentials(); return 401 }, issued('T1', 'R1'))
res = await authorizedFetch('/api/x')
ok(res.status === 401 && tokenCalls === 0 && access() === null, `a 401 after sign-out refreshes nothing: token calls=${tokenCalls}`)

// No credentials at all: the 401 says so (the app shows sign-in).
clearCredentials()
stand(() => 401)
res = await authorizedFetch('/api/x')
ok(res.status === 401 && signedOut === 1, `a 401 with nobody signed in reports signed out: out=${signedOut}`)

// ---------- a different sign-in is stored by the time the 401 arrives (another tab signed out and in) ----------

// OAuth sign-in A's request, answered when OAuth sign-in B is stored. B's token is not "A's token, refreshed
// by another tab": the request is not sent again under it, nothing is refreshed, and B stays.
oauth('A0', 'AR0', HOUR, 'a')
stand((b) => {
  if (b === 'A0') { oauth('B0', 'BR0', HOUR, 'b'); return 401 }
  return 200
}, issued('X', 'XR'))
res = await authorizedFetch('/api/x')
ok(res.status === 401 && tokenCalls === 0 && bearers() === 'A0' && signedOut === 0 && access() === 'B0/BR0', `a 401 for an earlier OAuth sign-in is not replayed under the new one: ${res.status} token calls=${tokenCalls} sent=[${bearers()}] out=${signedOut} ${access()}`)

// The same from a local session to an OAuth one.
clearCredentials()
local('L0', 'a')
stand((b) => {
  if (b === 'L0') { oauth('B0', 'BR0', HOUR, 'b'); return 401 }
  return 200
}, issued('X', 'XR'))
res = await authorizedFetch('/api/x')
ok(res.status === 401 && tokenCalls === 0 && bearers() === 'L0' && signedOut === 0 && access() === 'B0/BR0', `a 401 for an earlier local session is not replayed under a new OAuth sign-in: ${res.status} token calls=${tokenCalls} sent=[${bearers()}] out=${signedOut} ${access()}`)

// Sign-in B lands while A's refresh is at the token endpoint, which refuses A's refresh token. That ends A,
// which is already gone: B is not signed out.
oauth('A0', 'AR0', HOUR, 'a')
stand(() => 401, () => { oauth('B0', 'BR0', HOUR, 'b'); return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }) })
res = await authorizedFetch('/api/x')
ok(res.status === 401 && tokenCalls === 1 && signedOut === 0 && access() === 'B0/BR0' && bearers() === 'A0', `a refresh refused after a new sign-in leaves the new one in place: out=${signedOut} ${access()} sent=[${bearers()}]`)

// The same, and the token endpoint grants A's refresh: A's new tokens must not replace B's, nor carry the request.
oauth('A0', 'AR0', HOUR, 'a')
stand((b) => (b === 'A1' || b === 'B0' ? 200 : 401), () => { oauth('B0', 'BR0', HOUR, 'b'); return issued('A1', 'AR1')() })
res = await authorizedFetch('/api/x')
ok(res.status === 401 && signedOut === 0 && access() === 'B0/BR0' && session() === 'b' && bearers() === 'A0', `a refresh granted after a new sign-in does not overwrite it: ${res.status} out=${signedOut} ${access()} session=${session()} sent=[${bearers()}]`)

// Sign-in B lands while the retry is out, and the retry is refused: B is not signed out.
oauth('A0', 'AR0', HOUR, 'a')
stand((b) => {
  if (b === 'A1') oauth('B0', 'BR0', HOUR, 'b')
  return 401
}, issued('A1', 'AR1'))
res = await authorizedFetch('/api/x')
ok(res.status === 401 && signedOut === 0 && access() === 'B0/BR0' && bearers() === 'A0,A1', `a retry refused after a new sign-in leaves the new one in place: out=${signedOut} ${access()} sent=[${bearers()}]`)

// A token near its end whose refresh is refused: that ends A (signed out once), and the request goes out
// without a token. A sign-in that lands before its 401 is left alone.
oauth('A0', 'AR0', 10_000, 'a')
stand((b) => {
  if (b === null) { oauth('B0', 'BR0', HOUR, 'b'); return 401 }
  return 200
}, () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }))
res = await authorizedFetch('/api/x')
ok(res.status === 401 && signedOut === 1 && access() === 'B0/BR0', `after a refused early refresh, the tokenless 401 leaves a later sign-in alone: out=${signedOut} ${access()}`)

// ---------- the sign-in's id ----------

// It survives a refresh: the next 401 still belongs to the same sign-in, and is refreshed and retried.
oauth('A0', 'AR0', HOUR, 'a')
stand((b) => (b === 'A1' ? 200 : 401), issued('A1', 'AR1'))
res = await authorizedFetch('/api/x')
ok(res.status === 200 && session() === 'a' && access() === 'A1/AR1', `the sign-in's id is kept through a refresh: session=${session()} ${access()}`)
stand((b) => (b === 'A2' ? 200 : 401), issued('A2', 'AR2'))
res = await authorizedFetch('/api/x')
ok(res.status === 200 && tokenCalls === 1 && bearers() === 'A1,A2' && session() === 'a', `and the refreshed sign-in is refreshed again: ${res.status} ${bearers()} session=${session()}`)

// Another tab's refresh of the same sign-in is still reused (the id matches).
oauth('A0', 'AR0', HOUR, 'a')
stand((b) => {
  if (b === 'A0') { oauth('A1', 'AR1', HOUR, 'a'); return 401 }
  return b === 'A1' ? 200 : 401
}, issued('X', 'XR'))
res = await authorizedFetch('/api/x')
ok(res.status === 200 && tokenCalls === 0 && bearers() === 'A0,A1', `another tab's refresh of the same sign-in is reused: ${res.status} token calls=${tokenCalls} ${bearers()}`)

// Credentials stored by 0.1.28 have no id. They are refreshed as before and are given none (the first block
// above already runs on such credentials).
oauth('T0', 'R0')
stand((b) => (b === 'T1' ? 200 : 401), issued('T1', 'R1'))
res = await authorizedFetch('/api/x')
ok(res.status === 200 && access() === 'T1/R1' && session() === undefined, `credentials without an id refresh as before and get none: ${res.status} ${access()} session=${session()}`)

// A new sign-in over such credentials is a different one.
oauth('T0', 'R0')
stand((b) => {
  if (b === 'T0') { oauth('B0', 'BR0', HOUR, 'b'); return 401 }
  return 200
}, issued('X', 'XR'))
res = await authorizedFetch('/api/x')
ok(res.status === 401 && tokenCalls === 0 && bearers() === 'T0' && access() === 'B0/BR0', `a 401 for credentials without an id is not replayed under a new sign-in: sent=[${bearers()}] ${access()}`)

// ---------- the About card's clock ----------

// A refresh keeps when the sign-in began and resets when the token was issued.
{
  const began = Date.now() - 3 * HOUR
  saveCredentials({ kind: 'oauth', clientId: 'ui', access: 'T0', refresh: 'R0', expiresAt: Date.now() - 1000, session: 's', signedInAt: began, issuedAt: began + 2 * HOUR })
  stand((b) => (b === 'T1' ? 200 : 401), issued('T1', 'R1'))
  const before = Date.now()
  res = await authorizedFetch('/api/x')
  const c = loadCredentials()
  ok(res.status === 200 && c?.kind === 'oauth' && c.signedInAt === began && (c.issuedAt ?? 0) >= before && c.session === 's',
    `a refresh keeps signedInAt and resets issuedAt: ${JSON.stringify(c && { ...c, access: undefined, refresh: undefined })}`)
  const t = oauthTimes(c, before + 1000)
  ok(t !== null && t.signedInAgo! >= 3 * HOUR && t.issuedAgo! <= 1000 && t.refreshIn > 58 * 60_000 && t.refreshIn <= 59 * 60_000 + 1000,
    `oauthTimes: refresh comes a minute before expiry: ${JSON.stringify(t)}`)
}

// Credentials from an earlier version: neither time is made up, not even by a refresh for signedInAt.
oauth('T0', 'R0', -1000)
let t = oauthTimes(loadCredentials(), Date.now())
ok(t !== null && t.signedInAgo === undefined && t.issuedAgo === undefined && t.refreshIn < 0, `earlier credentials have no times, and an overdue refresh is negative: ${JSON.stringify(t)}`)
stand((b) => (b === 'T1' ? 200 : 401), issued('T1', 'R1'))
await authorizedFetch('/api/x')
t = oauthTimes(loadCredentials(), Date.now())
ok(t !== null && t.signedInAgo === undefined && t.issuedAgo !== undefined, `after a refresh earlier credentials know when the token was issued, not when the sign-in began: ${JSON.stringify(t)}`)

// Not OAuth: no clock.
local('L0', 'l')
ok(oauthTimes(loadCredentials(), Date.now()) === null && oauthTimes(null, Date.now()) === null, 'a local sign-in, or none, has no OAuth clock')

const durs = [[0, '0s'], [42_000, '42s'], [307_000, '5m 07s'], [3_780_000, '1h 03m'], [187_200_000, '2d 4h'], [-5000, '0s']] as const
ok(durs.every(([ms, want]) => duration(ms) === want), `duration: ${durs.map(([ms]) => duration(ms)).join(', ')}`)

if (fails) {
  console.error(`${fails} failed`)
  process.exit(1)
}
console.log('all passed')
