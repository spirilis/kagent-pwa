// One-axis swipes from pointer events, for the chat (left/right between chats), rows (reveal actions) and the
// menu sheet (down to close, up on the bottom bar to open).
//
// - Touch and pen only by default: a mouse drag on a laptop is text selection.
// - A press must travel SLOP px before it counts; then the axis locks. If the other axis wins (a vertical
//   scroll under a horizontal swipe), the gesture is dropped for good and the browser keeps scrolling.
// - Presses that start within `edge` px of the screen's sides are left alone (Android's back gesture), as are
//   presses inside `ignore` (code frames that scroll sideways, the composer) or while text is selected.
// - After a recognised swipe the click that follows is swallowed, so a row's link does not open.
// - The element needs a matching CSS touch-action (pan-y for horizontal swipes, none for the sheet), or the
//   browser scrolls natively and cancels the pointer.
// Moves, ups and cancels are read on window rather than with setPointerCapture, which throws for pointers the
// browser does not know (synthetic ones in tests).
import { useEffect, useRef, type RefObject } from 'react'

export const SLOP = 10

export interface SwipeOptions {
  axis: 'x' | 'y'
  enabled?: boolean
  /** Ignore presses this close (px) to the left and right screen edges. */
  edge?: number
  /** Ignore presses that start inside an element matching this selector. */
  ignore?: string
  /** Mouse drags count too (default: touch and pen only). */
  mouse?: boolean
  /** The axis locked: the swipe is ours from here on. */
  onStart?: () => void
  /** Distance along the axis since the press (px; left/up negative). */
  onMove?: (d: number) => void
  /** Released: distance and velocity (px/ms) along the axis. */
  onEnd?: (d: number, v: number) => void
  /** The browser took the pointer back (pointercancel) after the swipe started. */
  onCancel?: () => void
}

export function useSwipe(ref: RefObject<HTMLElement | null>, opts: SwipeOptions) {
  const o = useRef(opts)
  o.current = opts
  const enabled = opts.enabled !== false

  useEffect(() => {
    const el = ref.current
    if (!el || !enabled) return
    let id: number | null = null
    let sx = 0
    let sy = 0
    let active = false
    let samples: { t: number; d: number }[] = []
    let swallow = 0

    const along = (e: PointerEvent) => (o.current.axis === 'x' ? e.clientX - sx : e.clientY - sy)
    const across = (e: PointerEvent) => (o.current.axis === 'x' ? e.clientY - sy : e.clientX - sx)

    const stop = () => {
      id = null
      active = false
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
    }

    const down = (e: PointerEvent) => {
      if (id !== null || !e.isPrimary) return
      if (e.pointerType === 'mouse' && (!o.current.mouse || e.button !== 0)) return
      const edge = o.current.edge ?? 0
      if (edge && (e.clientX < edge || e.clientX > window.innerWidth - edge)) return
      const t = e.target instanceof Element ? e.target : null
      if (o.current.ignore && t?.closest(o.current.ignore)) return
      const sel = window.getSelection()
      if (sel && !sel.isCollapsed && sel.anchorNode && el.contains(sel.anchorNode)) return
      id = e.pointerId
      sx = e.clientX
      sy = e.clientY
      samples = []
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
      window.addEventListener('pointercancel', cancel)
    }

    const move = (e: PointerEvent) => {
      if (e.pointerId !== id) return
      const d = along(e)
      if (!active) {
        const c = across(e)
        if (Math.hypot(d, c) < SLOP) return
        // The other axis won: this is a scroll, not ours.
        if (Math.abs(d) <= Math.abs(c)) return stop()
        active = true
        o.current.onStart?.()
      }
      samples.push({ t: e.timeStamp, d })
      while (samples.length > 2 && e.timeStamp - samples[0].t > 100) samples.shift()
      o.current.onMove?.(d)
    }

    const up = (e: PointerEvent) => {
      if (e.pointerId !== id) return
      if (active) {
        const d = along(e)
        const first = samples[0]
        const dt = first ? e.timeStamp - first.t : 0
        const v = first && dt > 0 ? (d - first.d) / dt : 0
        swallow = e.timeStamp
        stop()
        o.current.onEnd?.(d, v)
        return
      }
      stop()
    }

    const cancel = (e: PointerEvent) => {
      if (e.pointerId !== id) return
      const was = active
      stop()
      if (was) o.current.onCancel?.()
    }

    // The click after a swipe is not a tap.
    const click = (e: MouseEvent) => {
      if (swallow && e.timeStamp - swallow < 500) {
        e.preventDefault()
        e.stopPropagation()
      }
      swallow = 0
    }

    el.addEventListener('pointerdown', down)
    el.addEventListener('click', click, true)
    return () => {
      stop()
      el.removeEventListener('pointerdown', down)
      el.removeEventListener('click', click, true)
    }
  }, [ref, enabled])
}

/** prefers-reduced-motion, read when needed (gestures still work; they just do not animate). */
export const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches
