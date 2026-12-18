// Sign-in state. Two kinds of credentials: a local session (username and password, POST /api/v1/login), or
// OAuth (GitHub or an OIDC provider) through the server's own authorization server (a public PKCE client,
// ui.oauthClientId, redirect <issuer>/ui/callback).
// OAuth access tokens live 1 h; refresh tokens rotate on every use with no grace period, so refreshes are
// serialized across tabs with the Web Locks API and the stored credentials are re-read inside the lock.
import { randomId } from './kagent/randomId'

const KEY = 'kagent-pwa.auth'
// In localStorage, not sessionStorage: an app installed on the home screen may come back from GitHub in a
// different browsing context than the one that started the sign-in.
const PENDING = 'kagent-pwa.oauth-pending'
const REFRESH_EARLY_MS = 60_000

// `session` names one sign-in. It is set when the sign-in completes and kept through every refresh, so a
// refreshed token and the one it replaced are told apart from a different sign-in. Credentials stored by an
// earlier version have none, and none is added to them: two tabs would each make up their own.
// OAuth also keeps when the sign-in completed (`signedInAt`, kept through refreshes) and when the access token
// in hand was issued (`issuedAt`, reset by each refresh). Earlier versions stored neither; `issuedAt` appears at
// the next refresh, `signedInAt` only at the next sign-in.
export type Credentials =
  | { kind: 'local'; token: string; expiresAt: number; session?: string }
  | {
    kind: 'oauth'; clientId: string; access: string; refresh: string; expiresAt: number; session?: string
    signedInAt?: number; issuedAt?: number
  }

/** Which sign-in the credentials are: null for none. Without a `session` (stored by an earlier version), a
 * local token stands for itself (it never changes) and every OAuth sign-in counts as the same one. */
const sessionKey = (c: Credentials | null): string | null =>
  c ? c.session ?? (c.kind === 'local' ? c.token : 'oauth') : null

function attempt<T>(fn: () => T): T | undefined {
  try {
    return fn()
  } catch {
    return undefined
  }
}

export function loadCredentials(): Credentials | null {
  const raw = attempt(() => localStorage.getItem(KEY))
  if (!raw) return null
  return attempt(() => JSON.parse(raw) as Credentials) ?? null
}

export function saveCredentials(c: Credentials): void {
  attempt(() => localStorage.setItem(KEY, JSON.stringify(c)))
}

export function clearCredentials(): void {
  attempt(() => localStorage.removeItem(KEY))
}

// Called when the server rejects the credentials for good (refresh failed, local session expired or revoked).
let onSignedOut: (() => void) | undefined
export function setSignedOutHandler(fn: () => void) {
  onSignedOut = fn
}

function signedOut() {
  clearCredentials()
  onSignedOut?.()
}

/** Ends the sign-in `key` names, unless a different one (or none) is stored by now. */
function endSession(key: string | null) {
  if (sessionKey(loadCredentials()) === key) signedOut()
}

interface TokenResponse {
  access_token: string
  refresh_token: string
  expires_in: number
}

// The token endpoint gave no verdict: offline, a proxy error, or the server's sign-in store is down (503,
// temporarily_unavailable). The refresh token may still be good, so it is kept for a later try.
class Unavailable extends Error {}

async function tokenRequest(form: Record<string, string>): Promise<TokenResponse> {
  let res: Response
  try {
    res = await fetch('/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
    })
  } catch (e) {
    throw new Unavailable(`the server did not answer (${e})`)
  }
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    const msg = body.error_description || body.error || `token endpoint answered ${res.status}`
    if (res.status >= 500 || body.error === 'temporarily_unavailable') throw new Unavailable(msg)
    throw new Error(msg)
  }
  return body as TokenResponse
}

// What authorizedFetch answers when the refresh could not reach a verdict: a 503, so the connection banner shows
// the outage (with Retry) and the sign-in stays. A problem like the server's own (api.ts reads one by its code).
const unavailable = () =>
  new Response(JSON.stringify({ status: 503, code: 'signin_unavailable', title: 'Sign-in is temporarily unavailable', detail: 'Try again in a moment.' }), {
    status: 503,
    headers: { 'Content-Type': 'application/problem+json' },
  })

const withLock = <T,>(fn: () => Promise<T>): Promise<T> =>
  typeof navigator !== 'undefined' && navigator.locks
    ? (navigator.locks.request('kagent-pwa-refresh', fn) as Promise<T>)
    : fn()

// Refreshes the OAuth access token of the sign-in `key`. `staleAccess` is the token the caller saw fail or
// expire: if another tab already replaced it, that tab's result is used instead of spending the (rotated)
// refresh token again.
// null: there is no token for that sign-in (the server refused the refresh token, or a different sign-in or
// none is stored now). Throws Unavailable when there was no verdict.
async function refresh(staleAccess: string, key: string | null): Promise<string | null> {
  return withLock(async () => {
    const c = loadCredentials()
    if (!c || c.kind !== 'oauth' || sessionKey(c) !== key) return null
    if (c.access !== staleAccess && c.expiresAt - REFRESH_EARLY_MS > Date.now()) return c.access
    try {
      const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: c.refresh, client_id: c.clientId })
      const now = Date.now()
      const next: Credentials = {
        kind: 'oauth',
        clientId: c.clientId,
        access: t.access_token,
        refresh: t.refresh_token || c.refresh,
        expiresAt: now + t.expires_in * 1000,
        session: c.session,
        signedInAt: c.signedInAt,
        issuedAt: now,
      }
      // Signed out, or in again, while the token endpoint answered: these tokens belong to a sign-in that is
      // over, and must not replace the new one.
      if (sessionKey(loadCredentials()) !== key) return null
      saveCredentials(next)
      return next.access
    } catch (e) {
      if (e instanceof Unavailable) throw e
      return null
    }
  })
}

// The bearer token to send and the sign-in it belongs to, both from one read of the stored credentials. The
// token is refreshed first when it is about to expire (or always, without allowCached).
async function current(allowCached = true): Promise<{ token: string | null; key: string | null }> {
  const c = loadCredentials()
  const key = sessionKey(c)
  if (!c) return { token: null, key }
  if (c.kind === 'local') {
    if (c.expiresAt > Date.now()) return { token: c.token, key }
    signedOut()
    return { token: null, key }
  }
  if (allowCached && c.expiresAt - REFRESH_EARLY_MS > Date.now()) return { token: c.access, key }
  try {
    const t = await refresh(c.access, key)
    if (!t) endSession(key)
    // Without a token the request still goes out under this sign-in's key: its 401 is then nobody else's.
    return { token: t, key }
  } catch {
    // No verdict (Unavailable): send the old token and let the server answer; the sign-in stays.
    return { token: c.access, key }
  }
}

/** The OAuth sign-in's clock, for showing: how long ago it began and its token was issued (undefined when
 * credentials from an earlier version don't say), and how long until the token is refreshed. The refresh happens
 * on the first request after that point, so `refreshIn` can go below zero while the app is idle. null: not
 * signed in with OAuth. */
export function oauthTimes(c: Credentials | null, now: number): { signedInAgo?: number; issuedAgo?: number; refreshIn: number } | null {
  if (c?.kind !== 'oauth') return null
  return {
    signedInAgo: c.signedInAt === undefined ? undefined : now - c.signedInAt,
    issuedAgo: c.issuedAt === undefined ? undefined : now - c.issuedAt,
    refreshIn: c.expiresAt - REFRESH_EARLY_MS - now,
  }
}

// The bearer token to send, refreshed when it is about to expire (or always, without allowCached).
export async function currentToken(allowCached = true): Promise<string | null> {
  return (await current(allowCached)).token
}

// fetch with the bearer token; one 401 triggers a refresh and a retry, a second ends the session. A refresh
// that gets no verdict (the server's sign-in store is down, or the network) answers 503 and keeps the sign-in.
// A 401 speaks for the sign-in the request went out under. If a different one, or none, is stored by the time
// it arrives (signed out, or out and in again, here or in another tab), the 401 is returned as it is: it does
// not end the new sign-in, and the request is not sent again under it. The same holds while the refresh and
// the retry are out.
export async function authorizedFetch(input: string, init: RequestInit = {}): Promise<Response> {
  // Bodies are bytes or strings here (JSON, gRPC-Web frames), so the retry can send the same body again.
  const send = (token: string | null) => {
    const headers = new Headers(init.headers)
    if (token) headers.set('Authorization', `Bearer ${token}`)
    return fetch(input, { ...init, headers })
  }
  const { token: sent, key } = await current()
  let res = await send(sent)
  if (res.status === 401) {
    const c = loadCredentials()
    if (sessionKey(c) !== key) return res
    if (c?.kind === 'oauth' && sent) {
      let t: string | null
      try {
        // The token that failed, not the one stored now: another tab may have refreshed since, and then its
        // token is used rather than the rotated refresh token being spent a second time.
        t = await refresh(sent, key)
      } catch {
        return unavailable()
      }
      if (t) res = await send(t)
      if (res.status === 401) endSession(key)
    } else {
      signedOut()
    }
  }
  return res
}

// ---------- OAuth authorization code + PKCE ----------

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')

const randomString = (n: number) => b64url(crypto.getRandomValues(new Uint8Array(n)))

export const redirectUri = (issuer: string) => `${issuer}/ui/callback`

export async function startOAuth(issuer: string, clientId: string, returnTo: string): Promise<void> {
  const verifier = randomString(48)
  const state = randomString(16)
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
  attempt(() => localStorage.setItem(PENDING, JSON.stringify({ verifier, state, clientId, issuer, returnTo })))
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri(issuer),
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  })
  window.location.assign(`${issuer}/authorize?${params}`)
}

// Finishes the redirect back to /ui/callback; returns where the user was headed.
export async function finishOAuth(search: string): Promise<string> {
  const params = new URLSearchParams(search)
  const raw = attempt(() => localStorage.getItem(PENDING))
  attempt(() => localStorage.removeItem(PENDING))
  if (params.get('error')) {
    throw new Error(
      params.get('error') === 'access_denied'
        ? 'Sign-in was refused: this account is not allowed to use kagent here.'
        : params.get('error_description') || params.get('error') || 'Sign-in failed',
    )
  }
  if (!raw) throw new Error('This sign-in link has expired. Start again.')
  const pending = JSON.parse(raw) as { verifier: string; state: string; clientId: string; issuer: string; returnTo: string }
  const code = params.get('code')
  if (!code || params.get('state') !== pending.state) throw new Error('Sign-in failed: the response did not match the request.')
  const t = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(pending.issuer),
    client_id: pending.clientId,
    code_verifier: pending.verifier,
  })
  const now = Date.now()
  saveCredentials({
    kind: 'oauth',
    clientId: pending.clientId,
    access: t.access_token,
    refresh: t.refresh_token,
    expiresAt: now + t.expires_in * 1000,
    session: randomId(),
    signedInAt: now,
    issuedAt: now,
  })
  return pending.returnTo || '/'
}

// Username and password sign-in (auth.local on the server).
export async function localLogin(username: string, password: string): Promise<void> {
  const res = await fetch('/api/v1/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body.detail || `sign-in failed (${res.status})`)
  saveCredentials({ kind: 'local', token: body.access_token, expiresAt: Date.now() + body.expires_in * 1000, session: randomId() })
}
