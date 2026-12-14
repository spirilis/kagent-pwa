/** A length of time to the second, two units at most: "42s", "5m 07s", "1h 03m", "2d 4h". Negative counts as 0. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  const pad = (n: number) => String(n).padStart(2, '0')
  if (d) return `${d}d ${h}h`
  if (h) return `${h}h ${pad(m)}m`
  if (m) return `${m}m ${pad(s % 60)}s`
  return `${s % 60}s`
}
