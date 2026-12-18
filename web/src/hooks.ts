import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState, useSyncExternalStore } from 'react'

const WIDE = '(min-width: 1024px)'

// Laptop layout (sidebar, wider grids) vs phone layout (bottom bar). Phones come first.
export function useWide(): boolean {
  const [wide, setWide] = useState(() => window.matchMedia(WIDE).matches)
  useEffect(() => {
    const mq = window.matchMedia(WIDE)
    const on = () => setWide(mq.matches)
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  return wide
}

// A write. Every cached query is invalidated afterwards (not awaited, so the caller's own onSuccess runs
// first). Simple and always right for a small app; narrow it only when a page measurably refetches too much.
export function useWrite<TVars, TResult>(write: (vars: TVars) => Promise<TResult>) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: write,
    onSettled: () => {
      void qc.invalidateQueries()
    },
  })
}

// A per-browser preference kept in localStorage and shared live by every component and tab. Storage may be
// unavailable (private mode): then the choice lasts until reload.
export function preference<T extends string>(key: string, allowed: readonly T[], fallback: T) {
  const listeners = new Set<() => void>()
  let memory = fallback
  const read = (): T => {
    try {
      const v = localStorage.getItem(key)
      if (v && (allowed as readonly string[]).includes(v)) return v as T
    } catch {
      // storage unavailable
    }
    return memory
  }
  const subscribe = (on: () => void) => {
    listeners.add(on)
    const onStorage = (e: StorageEvent) => (e.key === key || e.key === null) && on() // null: storage was cleared
    window.addEventListener('storage', onStorage)
    return () => {
      listeners.delete(on)
      window.removeEventListener('storage', onStorage)
    }
  }
  const set = (v: T) => {
    memory = v
    try {
      localStorage.setItem(key, v)
    } catch {
      // not remembered
    }
    listeners.forEach((l) => l())
  }
  return { use: () => useSyncExternalStore(subscribe, read), set }
}

// Laptops: cards (gallery) or one-line rows (detail).
export const listView = preference('kagent-pwa.listView', ['gallery', 'detail'] as const, 'gallery')
