// Chat lists shared by the agent page, the recent list and the chat itself (which swipes through the same list
// in the same order).
import { useQuery } from '@tanstack/react-query'
import { errorText } from '../../api'
import { Trash } from '../../components/Icons'
import { useShell } from '../../components/Layout'
import { SessionService } from '../../gen/kagent/api/v1/sessions_pb'
import { useWrite } from '../../hooks'
import { rpc } from '../../rpc'

/** One agent's chats, in the order its page lists them. */
export function useAgentSessions(namespace: string, name: string) {
  return useQuery({
    queryKey: ['sessions', namespace, name],
    queryFn: async () =>
      (await rpc(SessionService).listSessions({ agent: { namespace, name }, page: { limit: 100 } })).sessions,
  })
}

/** The action behind a swiped chat row: delete it, after asking. */
export function DeleteChatButton({ id, name }: { id: string; name: string }) {
  const { toast } = useShell()
  const del = useWrite(() => rpc(SessionService).deleteSession({ sessionId: id }))
  const label = name || 'Untitled chat'
  return (
    <button type="button" className="swipe-act swipe-act-danger" aria-label={`Delete chat ${label}`}
      disabled={del.isPending}
      onClick={() => {
        if (!window.confirm(`Delete the chat “${label}”?`)) return
        del.mutate(undefined, { onSuccess: () => toast('Chat deleted'), onError: (e) => toast(errorText(e)) })
      }}>
      <Trash />Delete
    </button>
  )
}
