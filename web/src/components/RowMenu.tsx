// A row's actions behind a ⋮ button: a native popover (tap elsewhere, Escape or a choice closes it) under the
// button, or along the bottom of the screen where the browser cannot anchor one. A plain group of buttons, not an
// ARIA menu. In a list: <li className="menu-row"><Link className="row">…</Link><RowMenu …/></li>.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { Dots, Pencil, Trash } from './Icons'

export function RowMenu({ label, children }: { label: string; children: ReactNode }) {
  const id = useId()
  const pop = useRef<HTMLDivElement>(null)
  const dots = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  // A tap elsewhere only closes the menu: without this it would also open the row (or start the chat) under it.
  useEffect(() => {
    if (!open) return
    const inside = (e: Event) => pop.current?.contains(e.target as Node) || dots.current?.contains(e.target as Node)
    const swallow = (e: Event) => {
      e.preventDefault()
      e.stopPropagation()
    }
    const onDown = (e: Event) => {
      if (inside(e)) return
      // The click of this same press; a press that becomes a scroll has none.
      document.addEventListener('click', swallow, { capture: true, once: true })
      window.setTimeout(() => document.removeEventListener('click', swallow, true), 600)
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [open])
  return (
    <>
      <button ref={dots} type="button" className="icon-btn" aria-label={`Actions for ${label}`} popoverTarget={id}><Dots /></button>
      <div ref={pop} id={id} popover="auto" className="row-menu" role="group" aria-label={`Actions for ${label}`}
        onToggle={(e) => setOpen(e.newState === 'open')}
        onClickCapture={() => pop.current?.hidePopover()}>
        {children}
      </div>
    </>
  )
}

/** The menu's Edit: opens the edit page. */
export function EditItem({ label, to }: { label: string; to: string }) {
  return <Link className="row-menu-item" to={to} aria-label={`Edit ${label}`}><Pencil />Edit</Link>
}

/** The menu's Delete: asks first. */
export function DeleteItem({ label, question, disabled, onDelete }: { label: string; question: () => string; disabled?: boolean; onDelete: () => void }) {
  return (
    <button type="button" className="row-menu-item row-menu-danger" aria-label={`Delete ${label}`} disabled={disabled}
      onClick={() => {
        if (window.confirm(question())) onDelete()
      }}>
      <Trash />Delete
    </button>
  )
}
