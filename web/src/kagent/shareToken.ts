// Shim for the vendored conversation layer. Shared conversations are not offered in the PWA, and the Go
// proxy drops X-Share-Token anyway.
export function agentInstanceShareToken(_instanceId: string): string | undefined {
  return undefined
}
