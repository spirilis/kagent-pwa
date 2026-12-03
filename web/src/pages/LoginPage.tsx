// Sign in: OAuth (GitHub or an OIDC provider, through the server's own authorization server) and/or a
// username and password (auth.local). Which ones appear is the server's call (/api/v1/info).
import { useState } from 'react'
import { type Info } from '../api'
import { clearCredentials, localLogin, startOAuth } from '../auth'

export function LoginPage({ info, notice, onSignedIn }: { info: Info; notice?: string; onSignedIn: () => Promise<void> }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const a = info.auth
  const oauth = a.oauth && a.issuer && a.uiClientId
  const providers = a.providers ?? []
  // With one provider the button names it; with several, the server shows its own chooser.
  const oauthLabel = providers.length === 1 ? `Sign in with ${providers[0].displayName}` : 'Sign in with your account'
  return (
    <div className="center-page">
      <div className="signin">
        <span className="tape tape-y brand">kagent</span>
        <h1 className="title" style={{ fontSize: 40 }}>Sign in</h1>
        {notice && <p className="error">{notice}</p>}
        {oauth && (
          <button type="button" className="btn btn-ink btn-block" disabled={busy}
            onClick={() => {
              setBusy(true)
              const back = window.location.pathname.replace(/^\/ui/, '') + window.location.search
              void startOAuth(a.issuer!, a.uiClientId!, back).catch((e) => {
                setBusy(false)
                setError(String(e))
              })
            }}>
            {oauthLabel}
          </button>
        )}
        {oauth && a.local && <div className="or">or</div>}
        {a.local && (
          <form className="stack" onSubmit={async (e) => {
            e.preventDefault()
            setBusy(true)
            setError(null)
            try {
              await localLogin(username.trim(), password)
              await onSignedIn()
            } catch (err) {
              clearCredentials()
              setError(err instanceof Error ? err.message : String(err))
              setBusy(false)
            }
          }}>
            <div className="field">
              <label htmlFor="username">Username</label>
              <input id="username" className="input" autoComplete="username" autoCapitalize="none" spellCheck={false}
                value={username} onChange={(e) => setUsername(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="password">Password</label>
              <input id="password" className="input" type="password" autoComplete="current-password" value={password}
                onChange={(e) => setPassword(e.target.value)} />
            </div>
            <button type="submit" className="btn btn-block" disabled={busy || !username.trim() || !password}>Sign in</button>
          </form>
        )}
        {error && <p className="error">{error}</p>}
        {!oauth && !a.local && <p className="hint">This server has no sign-in method enabled.</p>}
      </div>
    </div>
  )
}
