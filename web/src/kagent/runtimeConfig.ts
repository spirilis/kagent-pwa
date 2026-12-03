// Shim for the vendored useConversation: how long a turn may go without a frame before it counts as stalled.
export function runtimeConfig(): { streamTimeoutMs: number } {
  return { streamTimeoutMs: 30 * 60_000 }
}
