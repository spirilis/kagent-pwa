// Chat titles. kagent keeps one display name per chat (Session.name, set by SessionService/UpdateSessionName,
// only by the chat's owner) and never fills it in itself. So after each turn the browser sends the chat's last
// few exchanges to the titler agent (the server's titlerAgent) and saves its one-line reply as the name. Chats
// without a name (older ones, scheduled runs) are titled when a list shows them.
//
// The titler is an ordinary kagent agent, so its model, credentials and egress are kagent's. Every call to an
// agent is a turn in some chat, and a new chat starts a runtime, so each user keeps one titler chat and sends a
// turn per title. That chat is replaced after ROTATE_AFTER turns, so its history stays short.
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { useAppNamespace, useInfo } from '../../api'
import { RuntimeState } from '../../gen/kagent/api/v1/runtime_pb'
import { SessionService, type Session } from '../../gen/kagent/api/v1/sessions_pb'
import { A2AService } from '../../gen/a2a_pb'
import { getConversationClient } from '../../kagent/conversation'
import type { ConversationMessage } from '../../kagent/conversation/types'
import { cleanTitle, textOf, titlePrompt } from './titleText'
import { newRequestId } from '../../kagentApi'
import { rpc } from '../../rpc'
import type { Chat } from './sessions'

export interface AgentRef { namespace: string; name: string }

/** Turns in one titler chat before it is replaced. */
export const ROTATE_AFTER = 20
/** Untitled chats a list titles each time it is shown. */
const BACKFILL = 3
const TITLER_CHAT_NAME = 'Chat titles'

// ---------------------------------------------------------------------------
// The titler chat
// ---------------------------------------------------------------------------

let titlerChat: { agent: string; id: string } | undefined

const agentKey = (a: AgentRef) => `${a.namespace}/${a.name}`
const created = (s: Session) => s.id // UUIDv7: ids sort by creation time

/** This user's newest live titler chat, if any. Older ones are deleted on the way (a refusal, e.g. one busy on
 * another device, is left for next time). */
async function findTitlerChat(titler: AgentRef): Promise<string | undefined> {
  const sessions = rpc(SessionService)
  const all = (await sessions.listSessions({ agent: titler, page: { limit: 100 } })).sessions
  const live = all.filter((s) => s.state !== RuntimeState.DELETING && s.state !== RuntimeState.DELETED)
    .sort((a, b) => (created(a) < created(b) ? 1 : -1))
  const keep = live.find((s) => s.state !== RuntimeState.FAILED)
  for (const s of live) if (s !== keep) void sessions.deleteSession({ sessionId: s.id }).catch(() => {})
  return keep?.id
}

/** This user's titler chat, replaced once it holds ROTATE_AFTER turns or can no longer be read (deleted in
 * kagent's UI, expired, or another user's after a sign-in on the same tab). */
async function titlerSession(titler: AgentRef): Promise<string> {
  const key = agentKey(titler)
  if (titlerChat?.agent !== key) {
    const id = await findTitlerChat(titler)
    titlerChat = id ? { agent: key, id } : undefined
  }
  if (titlerChat) {
    const id = titlerChat.id
    const turns = await rpc(A2AService).listTasks({
      tenant: key, contextId: id, pageSize: 100, historyLength: 0, includeArtifacts: false,
    }).then((r) => r.tasks.length, () => ROTATE_AFTER)
    if (turns < ROTATE_AFTER) return id
    void rpc(SessionService).deleteSession({ sessionId: id }).catch(() => {})
    titlerChat = undefined
  }
  const s = (await rpc(SessionService).createSession({ agent: titler, requestId: newRequestId(), name: TITLER_CHAT_NAME })).session
  if (!s) throw new Error('the controller created no titler chat')
  titlerChat = { agent: key, id: s.id }
  return s.id
}

/** One turn with the titler; its reply's text. */
async function askTitler(titler: AgentRef, prompt: string): Promise<string> {
  const id = await titlerSession(titler)
  const texts = new Map<string, string>()
  let last = ''
  try {
    for await (const ev of getConversationClient().send({
      conversation: { id, agent: agentKey(titler) }, text: prompt, signal: AbortSignal.timeout(180_000),
    })) {
      if (ev.type === 'message' && ev.message.role === 'agent') {
        const t = textOf(ev.message)
        if (t) { texts.set(ev.message.id, t); last = ev.message.id }
      } else if (ev.type === 'delta') {
        texts.set(ev.messageId, (texts.get(ev.messageId) ?? '') + ev.text)
        last = ev.messageId
      } else if (ev.type === 'error') {
        throw ev.error
      } else if (ev.type === 'status' && (ev.state === 'failed' || ev.state === 'canceled' || ev.state === 'input_required')) {
        throw new Error(`the titler's turn ended ${ev.state}`)
      }
    }
  } catch (e) {
    titlerChat = undefined // gone, failed or busy: look again next time
    throw e
  }
  return texts.get(last) ?? ''
}

/** Titles one chat from its messages (read from kagent when not given). Returns the new name, or undefined when
 * there was nothing to title or the name stays as it is. */
export async function titleChat(titler: AgentRef, chat: { id: string; agent: AgentRef }, messages?: ConversationMessage[]): Promise<string | undefined> {
  const [current, msgs] = await Promise.all([
    rpc(SessionService).getSession({ sessionId: chat.id }).then((r) => r.session?.name ?? ''),
    messages ?? getConversationClient().history({ id: chat.id, agent: agentKey(chat.agent) }).then((h) => h.messages),
  ])
  const prompt = titlePrompt(msgs, current)
  if (!prompt) return undefined
  const name = cleanTitle(await askTitler(titler, prompt))
  if (!name || name === current) return undefined
  await rpc(SessionService).updateSessionName({ sessionId: chat.id, name })
  return name
}

// One title at a time per tab: the titler chat takes one turn at a time.
let queue: Promise<void> = Promise.resolve()
const queued = new Set<string>()

/** Runs job after the ones before it. Resolves false when it failed (logged), true otherwise. */
function enqueue(id: string, job: () => Promise<void>): Promise<boolean> {
  if (queued.has(id)) return Promise.resolve(true)
  queued.add(id)
  const run = queue.then(job).then(() => true, (e: unknown) => {
    console.warn('chat title:', e)
    return false
  }).finally(() => queued.delete(id))
  queue = run.then(() => undefined)
  return run
}

/** Titling for the signed-in user, or undefined when the server names no titler agent. */
export function useTitler() {
  const name = useInfo().data?.titlerAgent
  const namespace = useAppNamespace()
  const qc = useQueryClient()
  return useMemo(() => {
    if (!name) return undefined
    const ref = { namespace, name }
    return {
      ref,
      /** Queues a title for the chat (no-op for the titler's own chats); false when it failed. */
      title(chat: { id: string; agent?: AgentRef }, messages?: ConversationMessage[]): Promise<boolean> {
        if (!chat.agent || agentKey(chat.agent) === agentKey(ref)) return Promise.resolve(true)
        const agent = chat.agent
        return enqueue(chat.id, async () => {
          const named = await titleChat(ref, { id: chat.id, agent }, messages)
          if (!named) return
          // In place, not a refetch: a list re-reads every agent's turns.
          qc.setQueriesData<Chat[]>({ queryKey: ['sessions'] }, (old) =>
            old?.map((c) => (c.id === chat.id ? { ...c, name: named } : c)))
          qc.setQueryData<Session>(['session', chat.id], (old) => (old ? { ...old, name: named } : old))
        })
      },
    }
  }, [name, namespace, qc])
}

const tried = new Set<string>()

/** Titles the first few untitled chats of a list, each once per page load (again on a later list read if the
 * attempt failed, e.g. while the titler agent was not ready). */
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

const SHOW_KEY = 'kagent-pwa.showTitler'
const listeners = new Set<() => void>()
let showMemory = false

function getShowTitler(): boolean {
  try {
    return localStorage.getItem(SHOW_KEY) === 'true'
  } catch {
    return showMemory
  }
}

export function setShowTitler(on: boolean): void {
  showMemory = on
  try {
    if (on) localStorage.setItem(SHOW_KEY, 'true')
    else localStorage.removeItem(SHOW_KEY)
  } catch {
    // not remembered
  }
  listeners.forEach((l) => l())
}

function subscribe(on: () => void) {
  listeners.add(on)
  const onStorage = (e: StorageEvent) => { if (e.key === SHOW_KEY || e.key === null) on() }
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(on)
    window.removeEventListener('storage', onStorage)
  }
}

export const useShowTitler = () => useSyncExternalStore(subscribe, getShowTitler)

/** The titler agent's name while it is hidden from the lists (the default), else undefined. */
export function useHiddenAgent(): string | undefined {
  const name = useInfo().data?.titlerAgent
  return useShowTitler() ? undefined : name || undefined
}
