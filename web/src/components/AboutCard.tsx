// What the kagent tape at the top opens: this app and its version, who is signed in (just the name; Me has the
// rest), and for an OAuth sign-in how old it and its access token are and when the token is next refreshed. A
// native modal <dialog> (Escape, the back gesture, a tap outside or the X close it), 70% of the screen.
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { api, useInfo } from '../api'
import { loadCredentials, oauthTimes } from '../auth'
import { duration } from './duration'
import { Cross } from './Icons'
import { useControllerVersion } from './Layout'

export function AboutCard({ open, onClose }: { open: boolean; onClose: () => void }) {
  const dlg = useRef<HTMLDialogElement>(null)
  const pressedOutside = useRef(false)
  useEffect(() => {
    const d = dlg.current
    if (!d) return
    if (open && !d.open) d.showModal()
    if (!open && d.open) d.close()
  }, [open])
  const outside = (e: { clientX: number; clientY: number }) => {
    const r = dlg.current!.getBoundingClientRect()
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
  }
  return (
    <dialog ref={dlg} className="card-dialog about-card" aria-labelledby="about-title" onClose={onClose}
      onPointerDown={(e) => (pressedOutside.current = outside(e))}
      onClick={(e) => {
        if (pressedOutside.current && outside(e)) onClose()
      }}>
      <div className="card-dialog-head">
        <div className="card-dialog-titles">
          <span className="eyebrow">About</span>
          <h2 id="about-title" className="card-dialog-title">kagent-pwa</h2>
        </div>
        <button type="button" className="icon-btn" aria-label="Close about" onClick={onClose}><Cross size={22} /></button>
      </div>
      {open && <AboutBody />}
    </dialog>
  )
}

function AboutBody() {
  const info = useInfo().data
  const version = useControllerVersion()
  const me = useQuery({ queryKey: ['whoami'], queryFn: api.whoami })
  const u = me.data?.user
  // Read again every second: a request here or in another tab may refresh the token while the card is open.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const times = oauthTimes(loadCredentials(), now)
  return (
    <div className="card-dialog-body">
      <dl className="kv">
        <dt>version</dt><dd className="mono">{info?.version ?? '…'}</dd>
        <dt>kagent</dt><dd className="mono">{version.data?.kagentVersion ?? '…'}</dd>
      </dl>
      <div className="dl-part">
        <p className="eyebrow">Signed in as</p>
        <dl className="kv">
          <dt>user</dt><dd>{u ? u.displayName || u.username || u.name : '…'}</dd>
          <dt>principal</dt><dd className="mono">{u?.name ?? '…'}</dd>
        </dl>
      </div>
      {times && (
        <div className="dl-part" role="group" aria-label="OAuth sign-in">
          <p className="eyebrow">OAuth sign-in</p>
          <dl className="kv">
            <dt>signed in</dt><dd>{times.signedInAgo === undefined ? 'before this version kept it' : `${duration(times.signedInAgo)} ago`}</dd>
            <dt>token issued</dt><dd>{times.issuedAgo === undefined ? 'not known until its next refresh' : `${duration(times.issuedAgo)} ago`}</dd>
            <dt>refresh</dt><dd>{times.refreshIn > 0 ? `in ${duration(times.refreshIn)}` : 'due with the next request'}</dd>
          </dl>
        </div>
      )}
    </div>
  )
}
