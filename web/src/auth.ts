// Sign-in state. Two kinds of credentials: a local session (username and password, POST /api/v1/login), or
// OAuth (GitHub or an OIDC provider) through the server's own authorization server (a public PKCE client,
// ui.oauthClientId, redirect <issuer>/ui/callback).
// OAuth access tokens live 1 h; refresh tokens rotate on every use with no grace period, so refreshes are
// serialized across tabs with the Web Locks API and the stored credentials are re-read inside the lock.

const KEY = 'kagent-pwa.auth'
// In localStorage, not sessionStorage: an app installed on the home screen may come back from GitHub in a
// different browsing context than the one that started the sign-in.
const PENDING = 'kagent-pwa.oauth-pending'
const REFRESH_EARLY_MS = 60_000

export type Credentials =
  | { kind: 'local'; token: string; expiresAt: number }
  | { kind: 'oauth'; clientId: string; access: string; refresh: string; expiresAt: number }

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
// the outage (with Retry) and the sign-in stays.
const unavailable = () =>
  new Response(JSON.stringify({ title: 'Sign-in is temporarily unavailable', detail: 'Try again in a moment.' }), {
    status: 503,
    headers: { 'Content-Type': 'application/problem+json' },
  })

const withLock = <T,>(fn: () => Promise<T>): Promise<T> =>
  typeof navigator !== 'undefined' && navigator.locks
    ? (navigator.locks.request('kagent-pwa-refresh', fn) as Promise<T>)
    : fn()

// Refreshes the OAuth access token. `staleAccess` is the token the caller saw fail or expire: if another
// tab already replaced it, that tab's result is used instead of spending the (rotated) refresh token again.
// null: the server refused the refresh token (signed out). Throws Unavailable when there was no verdict.
async function refresh(staleAccess: string): Promise<string | null> {
  return withLock(async () => {
    const c = loadCredentials()
    if (!c || c.kind !== 'oauth') return null
    if (c.access !== staleAccess && c.expiresAt - REFRESH_EARLY_MS > Date.now()) return c.access
    try {
      const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: c.refresh, client_id: c.clientId })
      const next: Credentials = {
        kind: 'oauth',
        clientId: c.clientId,
        access: t.access_token,
        refresh: t.refresh_token || c.refresh,
        expiresAt: Date.now() + t.expires_in * 1000,
      }
      saveCredentials(next)
      return next.access
    } catch (e) {
      if (e instanceof Unavailable) throw e
      return null
    }
  })
}

// The bearer token to send, refreshed when it is about to expire (or always, with force).
export async function currentToken(allowCached = true): Promise<string | null> {
  const c = loadCredentials()
  if (!c) return null
  if (c.kind === 'local') {
    if (c.expiresAt > Date.now()) return c.token
    signedOut()
    return null
  }
  if (allowCached && c.expiresAt - REFRESH_EARLY_MS > Date.now()) return c.access
  try {
    const t = await refresh(c.access)
    if (!t) signedOut()
    return t
  } catch {
    // No verdict (Unavailable): send the old token and let the server answer; the sign-in stays.
    return c.access
  }
}

// fetch with the bearer token; one 401 triggers a refresh and a retry, a second ends the session. A refresh
// that gets no verdict (the server's sign-in store is down, or the network) answers 503 and keeps the sign-in.
// A 401 speaks for the credential the request went out with: if a different one is stored by the time it
// arrives (signed out and in again meanwhile), it neither ends that new session nor is the request sent again
// under it.
export async function authorizedFetch(input: string, init: RequestInit = {}): Promise<Response> {
  // Bodies are bytes or strings here (JSON, gRPC-Web frames), so the retry can send the same body again.
  const send = (token: string | null) => {
    const headers = new Headers(init.headers)
    if (token) headers.set('Authorization', `Bearer ${token}`)
    return fetch(input, { ...init, headers })
  }
  const sent = await currentToken()
  let res = await send(sent)
  if (res.status === 401) {
    const c = loadCredentials()
    if (c?.kind === 'oauth' && sent) {
      let t: string | null
      try {
        // The token that failed, not the one stored now: another tab may have refreshed since, and then its
        // token is used rather than the rotated refresh token being spent a second time.
        t = await refresh(sent)
      } catch {
        return unavailable()
      }
      if (t) res = await send(t)
      if (res.status === 401) signedOut()
    } else if ((c ? (c.kind === 'oauth' ? c.access : c.token) : null) === sent) {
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
  saveCredentials({
    kind: 'oauth',
    clientId: pending.clientId,
    access: t.access_token,
    refresh: t.refresh_token,
    expiresAt: Date.now() + t.expires_in * 1000,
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
  saveCredentials({ kind: 'local', token: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 })
}
