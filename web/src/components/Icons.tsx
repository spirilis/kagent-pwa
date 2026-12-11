// Inline stroke icons (currentColor; decorative unless their button carries the label).
import type { ReactNode } from 'react'

const Svg = ({ size = 22, children }: { size?: number; children: ReactNode }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
)

type P = { size?: number }
export const ChatIcon = ({ size }: P) => <Svg size={size}><path d="M4 5h16v11H9l-5 4z" /></Svg>
export const ClockIcon = ({ size }: P) => <Svg size={size}><circle cx="12" cy="12" r="8.5" /><path d="M12 7v5l3 2" /></Svg>
export const ToolIcon = ({ size }: P) => (
  <Svg size={size}><path d="M14.5 5.5a4 4 0 0 0-5.2 5.2L4 16l4 4 5.3-5.3a4 4 0 0 0 5.2-5.2l-2.6 2.6-2.4-.6-.6-2.4z" /></Svg>
)
export const ShieldIcon = ({ size }: P) => <Svg size={size}><path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z" /><path d="M9 12l2 2 4-4" /></Svg>
export const User = ({ size }: P) => <Svg size={size}><circle cx="12" cy="8" r="4" /><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6" /></Svg>
export const Plus = ({ size = 18 }: P) => <Svg size={size}><path d="M12 5v14M5 12h14" /></Svg>
export const Play = ({ size = 18 }: P) => <Svg size={size}><path d="M7 5l12 7-12 7z" /></Svg>
export const Send = ({ size = 20 }: P) => <Svg size={size}><path d="M4 12l16-8-6 16-2-6z" /></Svg>
export const Stop = ({ size = 18 }: P) => <Svg size={size}><rect x="6" y="6" width="12" height="12" rx="1.5" /></Svg>
export const Mic = ({ size = 20 }: P) => <Svg size={size}><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></Svg>
export const Back = ({ size = 22 }: P) => <Svg size={size}><path d="M15 5l-7 7 7 7" /></Svg>
export const Down = ({ size = 22 }: P) => <Svg size={size}><path d="M12 5v14M6 13l6 6 6-6" /></Svg>
export const Chevron = ({ size = 18 }: P) => <Svg size={size}><path d="M9 5l7 7-7 7" /></Svg>
export const Check = ({ size = 16 }: P) => <Svg size={size}><path d="M5 12l5 5 9-10" /></Svg>
export const Cross = ({ size = 16 }: P) => <Svg size={size}><path d="M6 6l12 12M18 6L6 18" /></Svg>
export const Wrench = ToolIcon
export const Menu = ({ size }: P) => <Svg size={size}><path d="M4 7h16M4 12h16M4 17h16" /></Svg>
export const Trash = ({ size = 20 }: P) => (
  <Svg size={size}><path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 13h9l1-13M10 11v5.5M14 11v5.5" /></Svg>
)
export const Dots = ({ size }: P) => <Svg size={size}><path d="M12 5v.01M12 12v.01M12 19v.01" strokeWidth="3.4" /></Svg>
export const Pencil = ({ size = 20 }: P) => (
  <Svg size={size}><path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4" /></Svg>
)
export const Pause = ({ size = 20 }: P) => <Svg size={size}><path d="M9 5v14M15 5v14" /></Svg>

/** A small status dot with an accessible name: ok (green), warn (yellow), bad (red), idle (grey). */
export function StatusDot({ tone, label }: { tone: 'ok' | 'warn' | 'bad' | 'idle'; label: string }) {
  return (
    <span className={`dot dot-${tone}`} role="img" aria-label={label} title={label} />
  )
}
