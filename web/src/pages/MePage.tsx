// Who you are: your auth.kagent.dev/User first (the subject future RBAC rules will name), then how the
// controller knows you, sign-out, the theme and this device's chat settings (Recent's length, how tool approvals
// are answered, the titler agent), then the server facts.
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { api, type Info } from '../api'
import { TopBar, useControllerVersion } from '../components/Layout'
import { ThemeSwitch } from '../components/ThemeSwitch'
import { setPerCallApproval, usePerCallApproval } from './chats/approvals'
import { RECENT_MAX, RECENT_MIN, recentCount, setRecentLimit, useRecentLimit } from './chats/sessions'
import { setShowTitler, useShowTitler } from './chats/titler'

export function MePage({ info, onSignOut }: { info: Info; onSignOut: () => void }) {
  const me = useQuery({ queryKey: ['whoami'], queryFn: api.whoami })
  const version = useControllerVersion()
  const showTitler = useShowTitler()
  const perCall = usePerCallApproval()
  const u = me.data?.user
  const c = me.data?.controller
  return (
    <>
      <TopBar />
      <section className="hero">
        <h1 className="title">{u?.displayName || u?.username || u?.name || '…'}</h1>
        {u?.email && <p className="lede">{u.email}</p>}
      </section>
      {u && (
        <section className="section">
          <p className="eyebrow">Your user</p>
          <pre className="yaml" aria-label="auth.kagent.dev User">{[
            `apiGroup: ${u.apiGroup}`,
            `kind: ${u.kind}`,
            `name: ${u.name}`,
            'groups:',
            ...u.groups.map((g) => `- ${g}`),
          ].join('\n')}</pre>
          <p className="hint">Today everyone who signs in may use the whole cluster. This is the subject that
            Kubernetes RBAC rules will name when access is narrowed.</p>
        </section>
      )}
      {c && (
        <section className="section">
          <p className="eyebrow">How kagent knows you</p>
          <dl className="kv">
            <dt>user id</dt><dd className="mono">{c.userId}</dd>
            <dt>asserted as</dt><dd>{c.userIdFrom === 'map' ? 'x-user-id header, translated (userIdMap)'
              : c.mode === 'insecure' ? 'x-user-id header'
              : c.userIdFrom === c.userIdClaim ? `JWT claim ${c.userIdClaim}`
                : `JWT claim ${c.userIdFrom} (you have no ${c.userIdClaim} claim)`}</dd>
            <dt>issuer</dt><dd className="mono">{u?.issuer}</dd>
          </dl>
        </section>
      )}
      <section className="section">
        <button type="button" className="btn" onClick={onSignOut}>Sign out</button>
      </section>
      <section className="section">
        <ThemeSwitch />
      </section>
      <section className="section">
        <RecentLimitField />
        <p className="hint">How many chats ({RECENT_MIN}–{RECENT_MAX}) Chats lists under Recent. A chat opened from there swipes through the
          same ones (on this device).</p>
      </section>
      <section className="section">
        <label className="check">
          <input type="checkbox" role="switch" className="switch" checked={perCall}
            onChange={(e) => setPerCallApproval(e.target.checked)} />
          Decide each tool call separately
        </label>
        <p className="hint">When an agent asks to run several tools at once, approve or reject each one. Off, one
          answer covers them all (on this device).</p>
      </section>
      {info.titlerAgent && (
        <section className="section">
          <label className="check">
            <input type="checkbox" role="switch" className="switch" checked={showTitler}
              onChange={(e) => setShowTitler(e.target.checked)} />
            Show the titler agent
          </label>
          <p className="hint">{info.titlerAgent} names your chats after each turn and drafts new agents when asked.
            It and its own chats are hidden from the lists unless this is on (on this device).</p>
        </section>
      )}
      <section className="section facts">
        <dl className="kv">
          <dt>signed in with</dt><dd>{u?.provider}</dd>
          <dt>kagent-pwa</dt><dd>{info.version}</dd>
          <dt>kagent</dt><dd>{version.data?.kagentVersion ?? '…'}</dd>
        </dl>
      </section>
    </>
  )
}

/** Recent's length: saved as you type whenever the field holds a whole number in range; on leaving the field
 * anything else goes back to the saved number. */
function RecentLimitField() {
  const saved = useRecentLimit()
  const [draft, setDraft] = useState<string>()
  const value = draft ?? String(saved)
  const valid = recentCount(value) !== undefined
  return (
    <div className="field">
      <label htmlFor="recent-limit">Recent chats</label>
      <input id="recent-limit" className="input" type="number" inputMode="numeric" min={RECENT_MIN} max={RECENT_MAX}
        step={1} value={value} aria-invalid={!valid}
        onChange={(e) => {
          setDraft(e.target.value)
          const n = recentCount(e.target.value)
          if (n !== undefined) setRecentLimit(n)
        }}
        onBlur={() => setDraft(undefined)} />
    </div>
  )
}
