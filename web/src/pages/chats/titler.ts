// Chat titles. kagent keeps one display name per chat (Session.name, set only by the chat's owner) and never
// fills it in itself. The kagent-pwa server titles chats: it reads the chat's last exchanges, asks the titler
// agent (the server's titlerAgent) in a titler chat it keeps for each user, and saves the reply as the name. It
// also rotates and cleans up those titler chats. The browser only asks: after a turn finishes, and for the first
// few untitled chats a list shows.
//
// Asking never blocks anything: requestTitle is fire-and-forget, and a background poller (a setTimeout chain,
// outside React, paused while the tab is hidden) checks the outstanding requests every info.titler.pollMs. When a
// title lands, the cached chat lists and chat are updated in place, so only the title text re-renders.
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useEffect, useMemo } from 'react'
import { useAppNamespace, useInfo } from '../../api'
import { authorizedFetch } from '../../auth'
import { stored } from '../../stored'
import type { Session } from '../../gen/kagent/api/v1/sessions_pb'
import type { Chat } from './sessions'

export interface AgentRef { namespace: string; name: string }

/** Untitled chats a list asks titles for each time it is shown. */
const BACKFILL = 3
/** A request still unanswered after this long is dropped (the next view asks again). */
const GIVE_UP_MS = 180_000

const agentKey = (a: AgentRef) => `${a.namespace}/${a.name}`

// ---------------------------------------------------------------------------
// Requests and the background poller (one per tab)
// ---------------------------------------------------------------------------

let qc: QueryClient | undefined
let pollMs = 2000
let maxOutstanding = 5
/** Chat id -> when it was asked: titles the server is working on for this tab. */
const pending = new Map<string, number>()
let timer: ReturnType<typeof setTimeout> | undefined
/** Goes up when the session ends: an answer to a request sent before then is for nobody and is dropped. */
let epoch = 0

function named(id: string, name: string) {
  qc?.setQueriesData<Chat[]>({ queryKey: ['sessions'] }, (old) => old?.map((c) => (c.id === id ? { ...c, name } : c)))
  qc?.setQueryData<Session>(['session', id], (old) => (old ? { ...old, name } : old))
}

const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'

function schedule() {
  if (timer === undefined && pending.size > 0 && !hidden()) timer = setTimeout(() => void poll(), pollMs)
}

if (typeof document !== 'undefined') document.addEventListener('visibilitychange', schedule)

interface TitleState { state: 'queued' | 'running' | 'done' | 'failed' | 'none'; name?: string }

async function poll() {
  timer = undefined
  const now = Date.now()
  for (const [id, since] of pending) if (now - since > GIVE_UP_MS) { pending.delete(id); tried.delete(id) }
  if (pending.size === 0 || hidden()) return
  const ids = [...pending.keys()]
  const at = epoch
  try {
    const res = await authorizedFetch(`/api/v1/titles?${ids.map((id) => `chat=${encodeURIComponent(id)}`).join('&')}`)
    if (at !== epoch) return
    if (res.status === 401) return resetTitler() // the session is over: nothing here is anyone's to ask about
    if (res.ok) {
      const states = (await res.json()) as Record<string, TitleState>
      if (at !== epoch) return
      for (const id of ids) {
        const st = states[id]
        if (!st || st.state === 'queued' || st.state === 'running') continue
        pending.delete(id)
        if (st.state === 'done' && st.name) named(id, st.name)
        if (st.state !== 'done') tried.delete(id) // failed, or the server lost it: ask again on a later view
      }
    }
  } catch {
    // offline or the server restarting: try again next tick
  }
  schedule()
}

/** Times a request the server could not take (429, 503: busy, or no titling replica yet, e.g. during a
 * restart) is asked again on its own, after the server's Retry-After. */
const RETRIES = 3
const retrying = new Set<string>()
const retryTimers = new Set<ReturnType<typeof setTimeout>>()

/**
 * Forgets every title asked for, and stops the poller and the retries. Called when the session ends (sign-out,
 * or the server no longer taking the token): the requests were the last user's, so they must neither keep
 * polling without a token nor be asked again under the next sign-in.
 */
export function resetTitler() {
  epoch++
  pending.clear()
  retrying.clear()
  tried.clear()
  clearTimeout(timer)
  timer = undefined
  for (const t of retryTimers) clearTimeout(t)
  retryTimers.clear()
}

/** Asks the server to title a chat. Resolves false when it should be asked again on a later view (it was
 * refused, or offline); never rejects. */
async function requestTitle(id: string): Promise<boolean> {
  if (pending.has(id) || retrying.has(id)) return true
  if (pending.size >= maxOutstanding) return false
  return ask(id, 0)
}

async function ask(id: string, attempt: number): Promise<boolean> {
  const at = epoch
  try {
    const res = await authorizedFetch(`/api/v1/chats/${encodeURIComponent(id)}/title`, { method: 'POST' })
    if (at !== epoch) return true
    switch (res.status) {
      case 202: // queued
      case 409: // already underway
        pending.set(id, Date.now())
        schedule()
        return true
      case 200: { // already titled for its latest turn
        const body = (await res.json()) as { name?: string }
        if (at !== epoch) return true
        if (body.name) named(id, body.name)
        return true
      }
      case 404: // not a chat of ours (any more)
      case 422: // the titler's own chat
        return true
      case 429:
      case 503:
        if (attempt >= RETRIES) return false
        retrying.add(id)
        {
          const t = setTimeout(() => {
            retryTimers.delete(t)
            retrying.delete(id) // a further refusal marks it again
            void ask(id, attempt + 1).then((ok) => { if (!ok) tried.delete(id) })
          }, Math.min(Math.max(Number(res.headers.get('Retry-After')) || 5, 1), 60) * 1000)
          retryTimers.add(t)
        }
        return true
      default:
        return false
    }
  } catch {
    return at !== epoch // after a reset the answer is for nobody: nothing to ask again
  }
}

/** Titling for the signed-in user, or undefined when the server titles nothing. */
export function useTitler() {
  const info = useInfo().data
  const name = info?.titlerAgent
  const namespace = useAppNamespace()
  const client = useQueryClient()
  useEffect(() => {
    qc = client
    if (info?.titler) {
      pollMs = info.titler.pollMs || pollMs
      maxOutstanding = info.titler.maxOutstanding || maxOutstanding
    }
  }, [client, info])
  return useMemo(() => {
    if (!name) return undefined
    const ref = { namespace, name }
    return {
      ref,
      /** Asks for a title for the chat (not for the titler's own chats). Resolves false to ask again later. */
      title(chat: { id: string; agent?: AgentRef }): Promise<boolean> {
        if (!chat.agent || agentKey(chat.agent) === agentKey(ref)) return Promise.resolve(true)
        return requestTitle(chat.id)
      },
    }
  }, [name, namespace])
}

const tried = new Set<string>()

/** Asks titles for the first few untitled chats of a list, each once per page load (again on a later list
 * read if the server could not take it then, or the title failed). */
export function useBackfillTitles(chats: Chat[] | undefined) {
  const titler = useTitler()
  useEffect(() => {
    if (!titler || !chats) return
    const todo = chats.filter((c) => !c.name && !tried.has(c.id) && c.agent?.ref).slice(0, BACKFILL)
    for (const c of todo) {
      tried.add(c.id)
      void titler.title({ id: c.id, agent: c.agent!.ref! }).then((ok) => { if (!ok) tried.delete(c.id) })
    }
  }, [titler, chats])
}

// ---------------------------------------------------------------------------
// Showing the titler agent (off by default, per device)
// ---------------------------------------------------------------------------

const showTitler = stored('kagent-pwa.showTitler', false, (raw) => raw === 'true')
export const setShowTitler = showTitler.set
export const useShowTitler = showTitler.use

/** The titler agent's name while it is hidden from the lists (the default), else undefined. */
export function useHiddenAgent(): string | undefined {
  const name = useInfo().data?.titlerAgent
  return useShowTitler() ? undefined : name || undefined
}
