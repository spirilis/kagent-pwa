// Connection health for the banner (components/NetStatus.tsx): is the device offline, did the server stop
// answering, or has a request been waiting too long? API calls and uploads report here; picture downloads
// do not (a big photo on a weak signal is normal).
//
// "Waiting" is judged by activity, not age. An API call is slow after 5 s without an answer. An upload gets
// time in proportion to its size until the browser reports progress (some browsers report it only at the
// end), then 15 s between progress reports, and 30 s once every byte is sent (converting a big HEIC takes
// a while).
import { useSyncExternalStore } from 'react'

export const SLOW_MS = 5_000
export const UPLOAD_STALL_MS = 15_000
export const PROCESSING_MS = 30_000
// The slowest upload rate still considered normal, for the time an upload gets before its first progress.
const SLOW_UPLOAD_BYTES_PER_MS = 50 // 50 KB/s

interface Pending {
  // When the request last showed signs of life (start, or upload progress).
  active: number
  limit: number
}

export type NetState =
  | { kind: 'ok' }
  | { kind: 'offline' }
  | { kind: 'down' } // the last request could not reach the server
  | { kind: 'slow'; seconds: number }

const pending = new Set<Pending>()
let down = false
let state: NetState = { kind: 'ok' }
let timer: number | undefined
const listeners = new Set<() => void>()

function compute(): NetState {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return { kind: 'offline' }
  if (down) return { kind: 'down' }
  const now = Date.now()
  let waited = 0
  for (const p of pending) if (now - p.active >= p.limit) waited = Math.max(waited, now - p.active)
  return waited ? { kind: 'slow', seconds: Math.floor(waited / 1000) } : { kind: 'ok' }
}

function update() {
  const next = compute()
  const same = next.kind === state.kind && (next.kind !== 'slow' || (state.kind === 'slow' && state.seconds === next.seconds))
  if (!same) {
    state = next
    listeners.forEach((l) => l())
  }
  // Tick once a second while something is in flight (the slow check and its counter need it).
  if (pending.size > 0 && timer === undefined) timer = window.setInterval(update, 1000)
  if (pending.size === 0 && timer !== undefined) {
    window.clearInterval(timer)
    timer = undefined
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', update)
  window.addEventListener('offline', update)
  state = compute()
}

// A gateway that cannot reach the server (or one that is restarting) answers 502-504.
const unreachable = (status: number) => status >= 502 && status <= 504

export interface Tracker {
  // Upload progress (0..1): bytes are moving; once all are sent the server gets PROCESSING_MS.
  progress: (fraction: number) => void
  // The request finished: with an HTTP status, 'network' when it never got an answer, or 0 when the page gave it
  // up (a deadline, a page left): that says nothing about the server either way.
  end: (result: number | 'network') => void
}

// Tracks one request; uploadBytes marks an upload of that many bytes.
export function track(uploadBytes?: number): Tracker {
  const limit = uploadBytes === undefined ? SLOW_MS : Math.max(UPLOAD_STALL_MS, uploadBytes / SLOW_UPLOAD_BYTES_PER_MS)
  const p: Pending = { active: Date.now(), limit }
  pending.add(p)
  update()
  return {
    progress: (f) => {
      p.active = Date.now()
      p.limit = f >= 1 ? PROCESSING_MS : UPLOAD_STALL_MS
      update()
    },
    end: (result) => {
      pending.delete(p)
      if (result !== 0) down = result === 'network' || unreachable(result)
      update()
    },
  }
}

// Runs a fetch under a tracker.
export async function watched(send: () => Promise<Response>): Promise<Response> {
  const t = track()
  try {
    const res = await send()
    t.end(res.status)
    return res
  } catch (e) {
    t.end(e instanceof TypeError ? 'network' : 0)
    throw e
  }
}

// Forget a failure (before retrying), so the banner waits for the retry's verdict.
export function clearDown() {
  down = false
  update()
}

function subscribe(l: () => void) {
  listeners.add(l)
  return () => listeners.delete(l)
}

export function useNet(): NetState {
  return useSyncExternalStore(subscribe, () => state)
}
