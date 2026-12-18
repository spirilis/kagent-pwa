// Chat lists shared by the agent page, the recent list and the chat itself (which swipes through the list it was
// opened from, in the same order).
import { useQuery } from '@tanstack/react-query'
import { errorText, useAppNamespace } from '../../api'
import { useShell } from '../../components/Layout'
import { DeleteItem } from '../../components/RowMenu'
import { A2AService, TaskState } from '../../gen/a2a_pb'
import { SessionService, type Session } from '../../gen/kagent/api/v1/sessions_pb'
import { useWrite } from '../../hooks'
import { tsDate } from '../../kagentApi'
import { rpc } from '../../rpc'
import { stored } from '../../stored'
import { useHiddenAgent } from './titler'

/** A chat with the time it was last used (ms): its newest turn, or when the session last changed. `waiting`: that
 * turn stopped to ask the reader something (a tool approval, a question or a sign-in link) and has no answer yet. */
export type Chat = Session & { lastActive: number; waiting: boolean }

interface LastTurn { at: number; waiting: boolean }

/** When each of an agent's chats last had a turn, and whether that turn waits for the reader, by chat id. kagent moves a session's updatedAt only on lifecycle
 * changes and renames, so the time a turn last changed state (its task's status timestamp) is what tracks use.
 * A2A ListTasks without a context lists the tasks of all the caller's chats with the agent, 100 a page. */
async function lastTurns(namespace: string, name: string): Promise<Map<string, LastTurn>> {
  const last = new Map<string, LastTurn>()
  let pageToken = ''
  for (let i = 0; i < 50; i++) {
    const r = await rpc(A2AService).listTasks({
      tenant: `${namespace}/${name}`, pageSize: 100, pageToken, historyLength: 0, includeArtifacts: false,
    })
    for (const t of r.tasks) {
      const at = tsDate(t.status?.timestamp)?.getTime() ?? 0
      const state = t.status?.state
      // >= so that a chat whose tasks carry no time still reports its last-listed task.
      if (at >= (last.get(t.contextId)?.at ?? 0)) {
        last.set(t.contextId, { at, waiting: state === TaskState.INPUT_REQUIRED || state === TaskState.AUTH_REQUIRED })
      }
    }
    if (!r.nextPageToken || r.nextPageToken === pageToken) break
    pageToken = r.nextPageToken
  }
  return last
}

/** The caller's chats with one agent, or with every agent in a namespace, most recently used first. kagent lists
 * sessions by id (oldest first, 100 a page), so every page is read, then each agent's turns, before sorting. */
export async function listChats(of: { agent: { namespace: string; name: string } } | { namespace: string }): Promise<Chat[]> {
  const agent = 'agent' in of ? of.agent : undefined
  const sessions: Session[] = []
  let pageToken = ''
  for (let i = 0; i < 20; i++) {
    const r = await rpc(SessionService).listSessions({ agent, page: { limit: 100, pageToken } })
    sessions.push(...r.sessions)
    pageToken = r.page?.nextPageToken ?? ''
    if (!pageToken) break
  }
  const mine = 'namespace' in of ? sessions.filter((s) => s.agent?.ref?.namespace === of.namespace) : sessions
  const agents = new Map(mine.map((s) => [`${s.agent?.ref?.namespace}/${s.agent?.ref?.name}`, s.agent?.ref]))
  // A chat sorts by its newest turn. One with none (or whose agent cannot list its tasks) sorts by when it was
  // made: not by updatedAt, which a rename moves, so titling a chat would bring it to the top.
  const turns = await Promise.all([...agents.values()].map((ref) =>
    ref ? lastTurns(ref.namespace, ref.name).catch(() => new Map<string, LastTurn>()) : new Map<string, LastTurn>()))
  const last = new Map(turns.flatMap((m) => [...m]))
  return mine
    .map((s) => ({
      ...s,
      lastActive: last.get(s.id)?.at || (tsDate(s.createdAt ?? s.updatedAt)?.getTime() ?? 0),
      waiting: last.get(s.id)?.waiting ?? false,
    }))
    .sort((a, b) => b.lastActive - a.lastActive || (a.id < b.id ? 1 : -1))
}

/** One agent's chats, in the order its page lists them. `fresh` re-reads them each time a list page opens, so
 * a chat just used moves to the top. */
export function useAgentSessions(namespace: string, name: string, fresh = false, enabled = true) {
  return useQuery({
    queryKey: ['sessions', namespace, name],
    queryFn: () => listChats({ agent: { namespace, name } }),
    refetchOnMount: fresh ? 'always' : true,
    enabled,
  })
}

/** How many chats Recent lists (and a chat opened from it swipes through): set on Me, kept in this browser. */
export const RECENT_MIN = 1
export const RECENT_MAX = 100
export const RECENT_DEFAULT = 20
/** A whole number of chats within range, else undefined. */
export const recentCount = (raw: string | null): number | undefined => {
  if (raw === null || !/^\s*\d+\s*$/.test(raw)) return undefined
  const n = Number(raw)
  return n >= RECENT_MIN && n <= RECENT_MAX ? n : undefined
}
const recentLimit = stored('kagent-pwa.recentLimit', RECENT_DEFAULT, (raw) => recentCount(raw) ?? RECENT_DEFAULT)
export const setRecentLimit = recentLimit.set
export const useRecentLimit = recentLimit.use

/** The caller's most recently used chats in the app's namespace, with every agent but the hidden titler. The
 * limit applies in `select`, so changing it reads nothing again. `fresh` as for useAgentSessions. */
export function useRecentChats(fresh = false, enabled = true) {
  const ns = useAppNamespace()
  const hidden = useHiddenAgent()
  const limit = useRecentLimit()
  return useQuery({
    queryKey: ['sessions', 'recent', ns],
    queryFn: () => listChats({ namespace: ns }),
    select: (all) => all.filter((s) => s.agent?.ref?.name !== hidden).slice(0, limit),
    refetchOnMount: fresh ? 'always' : true,
    enabled,
  })
}

/** The mark on a chat row whose agent waits for the reader. */
export function WaitingFlag({ chat }: { chat: Chat }) {
  return chat.waiting ? <span className="tape tape-o row-flag">Waiting for you</span> : null
}

/** Delete in a chat row's ⋮ menu. */
export function DeleteChatItem({ id, name }: { id: string; name: string }) {
  const { toast } = useShell()
  const del = useWrite(() => rpc(SessionService).deleteSession({ sessionId: id }))
  const label = name || 'Untitled chat'
  return (
    <DeleteItem label={`chat ${label}`} question={() => `Delete the chat “${label}”?`} disabled={del.isPending}
      onDelete={() => del.mutate(undefined, { onSuccess: () => toast('Chat deleted'), onError: (e) => toast(errorText(e)) })} />
  )
}
