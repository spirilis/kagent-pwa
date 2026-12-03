import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { applyTheme } from './components/theme'
import './styles/app.css'

// The stored theme goes on <html> before the first render (the CSP forbids an inline script in index.html;
// until this runs the page follows the system scheme, which is the default anyway).
applyTheme()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
