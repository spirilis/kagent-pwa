// Swipe left/right between the pages of a list: an agent's page to the next agent, a schedule to the next
// schedule, an MCP server, template or agent's tools to the next in its Tools section, a policy to the next
// policy. (A chat swipes between its agent's chats with the same gesture, in ChatPage.)
//
// The page follows the finger, with resistance when there is nothing that way; a long or quick enough swipe
// slides it out and opens the neighbour (replacing the history entry, so Back still goes to the list), which
// slides in from that side. Presses inside `ignore` (rows with their own swipe, fields, buttons) are left alone.
// The pager must be a direct child of <main>: CSS stretches it to the bottom of the screen, so blank space swipes.
// Each page mounts fresh, so no editor state or slid-out transform carries over to the next.
import { useRef, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { reducedMotion, useSwipe } from './useSwipe'

type Direction = 'next' | 'prev'

/** Where `id` sits in `ids`, and its neighbours. */
export function neighbours(ids: string[], id: string) {
  const i = ids.indexOf(id)
  return {
    index: i,
    total: i < 0 ? 0 : ids.length,
    prev: i > 0 ? ids[i - 1] : undefined,
    next: i >= 0 && i < ids.length - 1 ? ids[i + 1] : undefined,
  }
}
export type Neighbours = ReturnType<typeof neighbours>

/** "2 of 5" for the top bar, when there is somewhere to swipe to. */
export function PagerPos({ sib, what }: { sib: Neighbours; what: string }) {
  if (sib.total < 2) return null
  return <span className="page-pos"><span className="sr-only">{what} </span>{sib.index + 1} of {sib.total}</span>
}

interface PagerProps {
  sib: Neighbours
  /** The path of a neighbour. */
  to: (id: string) => string
  ignore?: string
  /** No swiping (e.g. while an editor holds unsaved changes). */
  disabled?: boolean
  children: ReactNode
}

export function Pager(props: PagerProps) {
  return <PagerPage key={useLocation().pathname} {...props} />
}

function PagerPage({ sib, to, ignore, disabled, children }: PagerProps) {
  const ref = useRef<HTMLDivElement>(null)
  const navigate = useNavigate()
  const entered = (useLocation().state as { enter?: Direction } | null)?.enter
  const prev = disabled ? undefined : sib.prev
  const next = disabled ? undefined : sib.next
  const move = (x: number, animate: boolean) => {
    const el = ref.current
    if (!el) return
    el.style.transition = animate ? 'transform .18s ease-out' : 'none'
    el.style.transform = x ? `translateX(${x}px)` : ''
  }
  useSwipe(ref, {
    axis: 'x',
    edge: 24,
    ignore,
    enabled: !!(prev || next),
    onMove: (d) => {
      if (reducedMotion()) return
      move((d < 0 ? next : prev) ? d : d / 4, false)
    },
    onEnd: (d, v) => {
      const id = d < 0 ? next : prev
      const w = ref.current?.clientWidth ?? window.innerWidth
      const far = Math.abs(d) > Math.max(80, w * 0.3)
      const flick = Math.abs(d) > 40 && Math.abs(v) > 0.5 && Math.sign(v) === Math.sign(d)
      if (!id || !(far || flick)) return move(0, !reducedMotion())
      const go = () => navigate(to(id), { replace: true, state: { enter: d < 0 ? 'next' : 'prev' } })
      if (reducedMotion()) return go()
      move(d < 0 ? -w : w, true)
      window.setTimeout(go, 170)
    },
    onCancel: () => move(0, !reducedMotion()),
  })
  return <div ref={ref} className={`pager${entered ? ` enter-${entered}` : ''}`}>{children}</div>
}
