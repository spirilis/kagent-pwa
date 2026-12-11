// A small question with a button per answer: a native modal <dialog> (Escape, the back gesture or a tap outside
// closes it, which is no answer).
import { useEffect, useRef, type ReactNode } from 'react'

export function ChoiceDialog({ open, title, onClose, children }: { open: boolean; title: string; onClose: () => void; children: ReactNode }) {
  const dlg = useRef<HTMLDialogElement>(null)
  const pressedOutside = useRef(false)
  useEffect(() => {
    const d = dlg.current
    if (!d) return
    if (open && !d.open) d.showModal()
    if (!open && d.open) d.close()
  }, [open])
  const outside = (e: { clientX: number; clientY: number }) => {
    const r = dlg.current!.getBoundingClientRect()
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
  }
  return (
    <dialog ref={dlg} className="choice-dialog" aria-label={title} onClose={onClose}
      onPointerDown={(e) => (pressedOutside.current = outside(e))}
      onClick={(e) => {
        if (pressedOutside.current && outside(e)) onClose()
      }}>
      <h2 className="card-dialog-title">{title}</h2>
      {children}
    </dialog>
  )
}

export function Choice({ title, hint, onClick }: { title: string; hint: string; onClick: () => void }) {
  return (
    <button type="button" className="choice" onClick={onClick}>
      <span className="row-name">{title}</span>
      <span className="row-meta">{hint}</span>
    </button>
  )
}
