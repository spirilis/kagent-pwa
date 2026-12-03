// A list row whose actions sit behind it: swipe the row left to reveal them, right (or tap anywhere else) to
// put them away. One row is open at a time. On laptops (no swiping with a mouse) the actions simply sit at the
// end of the row. Closed actions are visibility: hidden, so they are neither tappable nor read out twice.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { reducedMotion, useSwipe } from './useSwipe'

let openId: string | null = null
const listeners = new Set<() => void>()
const subscribe = (on: () => void) => {
  listeners.add(on)
  return () => listeners.delete(on)
}
export function setOpenRow(id: string | null) {
  if (openId === id) return
  openId = id
  listeners.forEach((l) => l())
}
const useOpenRow = () => useSyncExternalStore(subscribe, () => openId)

export function SwipeRow({ id, actions, children, className = '' }: {
  id: string
  actions: ReactNode
  children: ReactNode
  className?: string
}) {
  const open = useOpenRow() === id
  const [dragging, setDragging] = useState(false)
  const front = useRef<HTMLDivElement>(null)
  const acts = useRef<HTMLDivElement>(null)
  const swallowTap = useRef(false)
  const base = useRef(0)
  const width = () => acts.current?.offsetWidth ?? 0

  const place = (x: number) => {
    if (front.current) front.current.style.transform = x ? `translateX(${x}px)` : ''
  }
  useLayoutEffect(() => {
    if (!dragging) place(open ? -width() : 0)
  }, [open, dragging])

  useSwipe(front, {
    axis: 'x',
    edge: 24,
    ignore: 'input, select, textarea, .switch-wrap',
    onStart: () => {
      base.current = openId === id ? -width() : 0
      if (openId !== id) setOpenRow(null)
      setDragging(true)
    },
    onMove: (d) => {
      const w = width()
      let x = base.current + d
      // Rubber band past either end.
      if (x > 0) x = x / 4
      if (x < -w) x = -w + (x + w) / 4
      place(reducedMotion() ? (x < -w / 2 ? -w : 0) : x)
    },
    onEnd: (d, v) => {
      const x = base.current + d
      const show = v < -0.3 ? true : v > 0.3 ? false : x < -width() / 2
      setOpenRow(show ? id : openId === id ? null : openId)
      setDragging(false)
    },
    onCancel: () => setDragging(false),
  })

  // While open: a press anywhere but the actions puts them away; a tap on the row itself only closes it.
  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node
      if (acts.current?.contains(t)) return
      if (front.current?.contains(t)) {
        swallowTap.current = true
        window.setTimeout(() => (swallowTap.current = false), 600)
      }
      setOpenRow(null)
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [open])
  // Leaving the page with a row open must not leave it open on return.
  useEffect(() => () => {
    if (openId === id) setOpenRow(null)
  }, [id])

  return (
    <li className={`swipe-row ${className}`} data-open={open || undefined} data-dragging={dragging || undefined}>
      <div ref={acts} className="swipe-actions" onClick={() => setOpenRow(null)}>{actions}</div>
      <div ref={front} className="swipe-front"
        onClickCapture={(e) => {
          if (!swallowTap.current) return
          swallowTap.current = false
          e.preventDefault()
          e.stopPropagation()
        }}>
        {children}
      </div>
    </li>
  )
}
