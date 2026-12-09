// Settings kept in this browser (localStorage), shared by every tab: a change in one shows in the others. A
// browser that refuses storage keeps the setting for this page only.
import { useSyncExternalStore } from 'react'

export interface Stored<T> {
  get: () => T
  set: (v: T) => void
  use: () => T
}

/** A setting under `key`. `parse` turns what is stored (null when nothing is) into a value; setting `fallback`
 * removes the key, so a default stays a default if it later changes. */
export function stored<T>(key: string, fallback: T, parse: (raw: string | null) => T): Stored<T> {
  const listeners = new Set<() => void>()
  let memory = fallback
  const get = () => {
    try {
      return parse(localStorage.getItem(key))
    } catch {
      return memory
    }
  }
  const set = (v: T) => {
    memory = v
    try {
      if (v === fallback) localStorage.removeItem(key)
      else localStorage.setItem(key, String(v))
    } catch {
      // not remembered
    }
    listeners.forEach((l) => l())
  }
  const subscribe = (on: () => void) => {
    listeners.add(on)
    const onStorage = (e: StorageEvent) => { if (e.key === key || e.key === null) on() }
    window.addEventListener('storage', onStorage)
    return () => {
      listeners.delete(on)
      window.removeEventListener('storage', onStorage)
    }
  }
  return { get, set, use: () => useSyncExternalStore(subscribe, get) }
}
