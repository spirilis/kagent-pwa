// System / Light / Dark as a segmented control (native radios, so arrow keys work). Saves on change.
import { useId } from 'react'
import { THEMES, setTheme, useTheme, type ThemeChoice } from './theme'

const LABEL: Record<ThemeChoice, string> = { system: 'System', light: 'Light', dark: 'Dark' }

export function ThemeSwitch({ className = '' }: { className?: string }) {
  const choice = useTheme()
  const name = useId()
  return (
    <fieldset className={`seg ${className}`} role="radiogroup" aria-labelledby={`${name}-legend`}>
      <legend id={`${name}-legend`} className="seg-legend">Theme</legend>
      <div className="seg-track">
        {THEMES.map((t) => (
          <label key={t} className="seg-opt">
            <input type="radio" name={name} value={t} checked={choice === t} onChange={() => setTheme(t)} />
            <span>{LABEL[t]}</span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}
