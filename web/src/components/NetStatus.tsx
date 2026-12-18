// A pill at the top of the screen when the connection is in trouble: offline, the server unreachable, or a
// request waiting longer than it should (see net.ts). "Connected again" shows briefly once it recovers.
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { clearDown, useNet } from '../net'

export function NetStatus() {
  const net = useNet()
  const qc = useQueryClient()
  const [recovered, setRecovered] = useState(false)
  const wasBad = useRef(false)

  useEffect(() => {
    if (net.kind === 'offline' || net.kind === 'down') {
      wasBad.current = true
      setRecovered(false)
      return
    }
    if (net.kind === 'ok' && wasBad.current) {
      wasBad.current = false
      setRecovered(true)
    }
  }, [net.kind])
  // Its own timer: one tied to net.kind was dropped when a slow request followed within the 2.5 s, and
  // "Connected again" then stayed until the next outage.
  useEffect(() => {
    if (!recovered) return
    const t = window.setTimeout(() => setRecovered(false), 2500)
    return () => window.clearTimeout(t)
  }, [recovered])

  const retry = () => {
    clearDown()
    void qc.refetchQueries({ type: 'active' })
    void qc.resumePausedMutations()
  }

  if (net.kind === 'offline') {
    return (
      <div className="net net-bad" role="alert">
        <span className="net-dot" aria-hidden="true" />
        Offline: no network. Changes wait until you are back in range.
      </div>
    )
  }
  if (net.kind === 'down') {
    return (
      <div className="net net-bad" role="alert">
        <span className="net-dot" aria-hidden="true" />
        Can't reach the server
        <button type="button" className="net-btn" onClick={retry}>Retry</button>
      </div>
    )
  }
  if (net.kind === 'slow') {
    return (
      <div className="net net-slow" role="status">
        <span className="net-spin" aria-hidden="true" />
        Waiting for the server… {net.seconds}s
      </div>
    )
  }
  if (recovered) {
    return (
      <div className="net net-ok" role="status">
        Connected again
      </div>
    )
  }
  return null
}
