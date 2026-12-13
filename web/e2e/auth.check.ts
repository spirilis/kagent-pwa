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
const { authorizedFetch, loadCredentials, saveCredentials, clearCredentials, setSignedOutHandler } = await import('../src/auth')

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
const oauth = (access: string, refresh: string, expiresIn = HOUR) => saveCredentials({ kind: 'oauth', clientId: 'ui', access, refresh, expiresAt: Date.now() + expiresIn })
const local = (token: string) => saveCredentials({ kind: 'local', token, expiresAt: Date.now() + HOUR })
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

if (fails) {
  console.error(`${fails} failed`)
  process.exit(1)
}
console.log('all passed')
