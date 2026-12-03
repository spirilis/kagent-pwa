// Light / dark / system. The colours themselves are CSS (light-dark() tokens in app.css, which follow the
// root's color-scheme); this only pins color-scheme through <html data-theme> and keeps the browser bar
// (<meta name="theme-color">) in step. "System" stores nothing and leaves data-theme off, so the page follows
// prefers-color-scheme even before this script runs.
import { useSyncExternalStore } from 'react'

export type ThemeChoice = 'system' | 'light' | 'dark'
export const THEMES: readonly ThemeChoice[] = ['system', 'light', 'dark']

const KEY = 'kagent-pwa.theme'
// The page background of each theme (kagent's bg tokens), for the browser's own bar.
const BAR = { light: '#f6f5f9', dark: '#08070c' } as const

const listeners = new Set<() => void>()
let memory: ThemeChoice = 'system'

export function getTheme(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY)
    if (v === 'light' || v === 'dark') return v
    if (v === null) return 'system'
  } catch {
    // storage unavailable: the choice lasts until reload
  }
  return memory
}

/** Reflects a choice on <html> and the theme-color metas. Called before the first render, too. */
export function applyTheme(choice: ThemeChoice = getTheme()): void {
  const root = document.documentElement
  if (choice === 'system') delete root.dataset.theme
  else root.dataset.theme = choice
  for (const m of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    const scheme = choice !== 'system' ? choice : m.media.includes('dark') ? 'dark' : 'light'
    m.content = BAR[scheme]
  }
}

export function setTheme(choice: ThemeChoice): void {
  memory = choice
  try {
    if (choice === 'system') localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, choice)
  } catch {
    // not remembered
  }
  applyTheme(choice)
  listeners.forEach((l) => l())
}

function subscribe(on: () => void) {
  listeners.add(on)
  // Another tab changed it.
  const onStorage = (e: StorageEvent) => {
    if (e.key !== KEY && e.key !== null) return
    applyTheme()
    on()
  }
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(on)
    window.removeEventListener('storage', onStorage)
  }
}

export const useTheme = () => useSyncExternalStore(subscribe, getTheme)
