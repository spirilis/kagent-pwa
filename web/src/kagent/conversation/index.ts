// Shim for the vendored useConversation: the one conversation transport the PWA uses.
import { A2AGrpcConversationClient } from './a2aGrpcConversationClient'
import type { ConversationClient } from './types'

let client: ConversationClient | undefined
export function getConversationClient(): ConversationClient {
  return (client ??= new A2AGrpcConversationClient())
}
