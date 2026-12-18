// App shell. Phones: a page header and a fixed bottom bar (Chats, Schedules, ☰ More: a sheet with the rest and
// the theme). Laptops (>= 1024 px): a sidebar with all five instead. A chat is full screen on phones (its
// composer takes the bottom bar's place). The kagent tape (sidebar, or a phone page's header) opens the About card.
import { useQuery } from '@tanstack/react-query'
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { NavLink, useLocation, useNavigationType } from 'react-router'
import { useWide } from '../hooks'
import { SystemService } from '../gen/kagent/api/v1/system_pb'
import { rpc } from '../rpc'
import { AboutCard } from './AboutCard'
import { ChatIcon, ClockIcon, Cross, Menu, ShieldIcon, ToolIcon, User } from './Icons'
import { ThemeSwitch } from './ThemeSwitch'
import { reducedMotion, useSwipe } from './useSwipe'

interface ShellContext {
  toast: (msg: string) => void
  about: () => void
}

const Ctx = createContext<ShellContext | null>(null)

export function useShell(): ShellContext {
  const c = useContext(Ctx)
  if (!c) throw new Error('useShell outside Layout')
  return c
}

const NAV = [
  { to: '/chats', label: 'Chats', icon: <ChatIcon /> },
  { to: '/schedules', label: 'Schedules', icon: <ClockIcon /> },
  { to: '/tools', label: 'Tools', icon: <ToolIcon /> },
  { to: '/egress', label: 'Egress', icon: <ShieldIcon /> },
  { to: '/me', label: 'Me', icon: <User /> },
]
// Phones: the first two are tabs; the rest live in the ☰ sheet.
const TABS = NAV.slice(0, 2)
const MORE = NAV.slice(2)

/** The controller's version; the fake controller used by tests and demos names itself, so say so on screen. */
export function useControllerVersion() {
  return useQuery({
    queryKey: ['version'],
    queryFn: () => rpc(SystemService).getVersion({}),
    staleTime: 5 * 60_000,
  })
}

export function Layout({ children }: { children: ReactNode }) {
  const wide = useWide()
  const { pathname } = useLocation()
  // A chat is /chats/<ns>/<agent>/<session>. Not the agent's edit page, which has the same shape: it is a form,
  // with the tab bar, opened at its top.
  const inChat = /^\/chats\/(?!templates\/)[^/]+\/[^/]+\/(?!edit(?:\/|$))[^/]+/.test(pathname)
  const immersive = !wide && inChat
  // A page opens at its top, not at the last page's scroll position (a chat sits at its bottom, which put Chats at
  // its end). Not for the browser's own back and forward, which restore the place, nor for a chat, which goes to
  // its newest message.
  const how = useNavigationType()
  useLayoutEffect(() => {
    if (how !== 'POP' && !inChat) window.scrollTo(0, 0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname])
  const version = useControllerVersion()
  const demo = version.data?.kagentVersion.startsWith('fake')
  const [message, setMessage] = useState<string | null>(null)
  const [menu, setMenu] = useState(false)
  const [about, setAbout] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const toast = useCallback((msg: string) => {
    setMessage(msg)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setMessage(null), 3500)
  }, [])
  const ctx = useMemo(() => ({ toast, about: () => setAbout(true) }), [toast])
  const inMore = MORE.some((n) => pathname === n.to || pathname.startsWith(`${n.to}/`))

  // A swipe up on the bottom bar opens the sheet.
  const bar = useRef<HTMLElement>(null)
  useSwipe(bar, {
    axis: 'y',
    enabled: !wide && !immersive,
    onEnd: (d, v) => {
      if (d < -30 || v < -0.3) setMenu(true)
    },
  })
  // Any navigation puts the sheet and the card away.
  useEffect(() => {
    setMenu(false)
    setAbout(false)
  }, [pathname])

  return (
    <Ctx.Provider value={ctx}>
      <div className={immersive ? 'shell immersive' : 'shell'}>
        {wide && (
          <aside className="sidebar">
            <Brand />
            <nav className="side-links" aria-label="Main">
              {NAV.map((n) => <NavLink key={n.to} to={n.to}>{n.icon}{n.label}</NavLink>)}
            </nav>
            <span className="spacer" />
            <ThemeSwitch className="side-theme" />
          </aside>
        )}
        <main className="main">
          {demo && <p className="demo" role="note">Demo data — not a real cluster</p>}
          {children}
        </main>
        {!wide && !immersive && (
          <nav ref={bar} className="bottombar" aria-label="Main">
            {TABS.map((n) => <NavLink key={n.to} to={n.to} className="tab">{n.icon}{n.label}</NavLink>)}
            <button type="button" className="tab" aria-haspopup="dialog" aria-expanded={menu}
              aria-current={inMore ? 'page' : undefined} onClick={() => setMenu(true)}>
              <Menu />More
            </button>
          </nav>
        )}
        {!wide && <MenuSheet open={menu} onClose={() => setMenu(false)} />}
        {/* Mounted only while open: it reads the clock every second, and it isn't in the page's way when shut. */}
        {about && <AboutCard open onClose={() => setAbout(false)} />}
        {message && <div className="toast" role="status">{message}</div>}
      </div>
    </Ctx.Provider>
  )
}

/** The ☰ sheet: a native modal dialog (focus moves in, Escape and the back gesture close it, the page behind
 * is inert). A tap on the backdrop or a swipe down also closes it. */
function MenuSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const dlg = useRef<HTMLDialogElement>(null)
  const pressedOutside = useRef(false)
  useEffect(() => {
    const d = dlg.current
    if (!d) return
    if (open && !d.open) {
      d.style.transform = ''
      d.showModal()
    }
    if (!open && d.open) d.close()
  }, [open])

  const outside = (e: { clientX: number; clientY: number }) => {
    const r = dlg.current!.getBoundingClientRect()
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
  }
  const slide = (y: number, animate: boolean) => {
    const d = dlg.current
    if (!d) return
    d.style.transition = animate ? '' : 'none'
    d.style.transform = y ? `translateY(${y}px)` : ''
  }
  useSwipe(dlg, {
    axis: 'y',
    enabled: open,
    onMove: (d) => !reducedMotion() && slide(Math.max(0, d), false),
    onEnd: (d, v) => {
      const h = dlg.current?.offsetHeight ?? 300
      if (d > h * 0.25 || (d > 30 && v > 0.4)) {
        if (reducedMotion()) return onClose()
        slide(h, true)
        window.setTimeout(onClose, 180)
      } else slide(0, true)
    },
    onCancel: () => slide(0, true),
  })

  return (
    <dialog ref={dlg} className="sheet" aria-label="More" onClose={onClose}
      onPointerDown={(e) => (pressedOutside.current = outside(e))}
      onClick={(e) => {
        if (pressedOutside.current && outside(e)) onClose()
      }}>
      <div className="sheet-grip" aria-hidden="true" />
      <div className="sheet-head">
        <span className="sheet-title">More</span>
        <button type="button" className="icon-btn" aria-label="Close menu" onClick={onClose}><Cross size={20} /></button>
      </div>
      <nav className="sheet-links" aria-label="More sections">
        {MORE.map((n) => <NavLink key={n.to} to={n.to} className="sheet-link" onClick={onClose}>{n.icon}{n.label}</NavLink>)}
      </nav>
      <ThemeSwitch />
    </dialog>
  )
}

/** The kagent tape, as a button that opens the About card. */
function Brand() {
  const { about } = useShell()
  return <button type="button" className="tape tape-y brand brand-btn" aria-haspopup="dialog" aria-label="About kagent-pwa" onClick={about}>kagent</button>
}

/** The sticky phone header: an optional back link, then the page's tape. */
export function TopBar({ back, backLabel, children }: { back?: string; backLabel?: string; children?: ReactNode }) {
  return (
    <header className="topbar">
      {back ? <NavLink className="back-link" to={back} aria-label={`Back to ${backLabel ?? 'list'}`}>‹ {backLabel ?? 'Back'}</NavLink>
        : <Brand />}
      <span className="spacer" />
      {children}
    </header>
  )
}
