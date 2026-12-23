import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { BrowserRouter, Navigate, Route, Routes, useNavigate } from 'react-router'
import { api, errorText, getInfo, isUnauthorized, type Info } from './api'
import { clearCredentials, finishOAuth, loadCredentials, setSignedOutHandler } from './auth'
import { Layout } from './components/Layout'
import { NetStatus } from './components/NetStatus'
import { LoginPage } from './pages/LoginPage'
import { MePage } from './pages/MePage'
import { AgentsPage } from './pages/chats/AgentsPage'
import { AgentChatsPage } from './pages/chats/AgentChatsPage'
import { AgentEditPage, AgentNewPage } from './pages/agents/AgentNewPage'
import { AgentGeneratePage } from './pages/agents/AgentGeneratePage'
import { TemplateEditPage, TemplateNewPage } from './pages/agents/TemplateNewPage'
import { TemplatePage, TemplatesPage } from './pages/agents/TemplatesPage'
import { ChatPage, clearQueuedMessages } from './pages/chats/ChatPage'
import { resetTitler } from './pages/chats/titler'
import { SchedulesPage } from './pages/schedules/SchedulesPage'
import { ScheduleDetailPage } from './pages/schedules/ScheduleDetailPage'
import { ScheduleNewPage } from './pages/schedules/ScheduleNewPage'
import { ToolsRoutes } from './pages/tools/ToolsRoutes'
import { EgressRoutes } from './pages/egress/EgressRoutes'

type AuthState =
  | { status: 'checking' }
  | { status: 'unreachable'; message: string }
  | { status: 'signed-out'; info: Info; notice?: string }
  | { status: 'signed-in'; info: Info }

const EXPIRED = 'Your session has ended. Sign in again.'

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 15_000, refetchOnWindowFocus: false, retry: (n, err) => !isUnauthorized(err) && n < 1 },
  },
})

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <NetStatus />
      <BrowserRouter basename="/ui">
        <Routes>
          <Route path="/callback" element={<Callback />} />
          <Route path="*" element={<Gate />} />
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>
  )
}

// Finishes an OAuth sign-in (redirect back to /ui/callback) and returns to where it started.
function Callback() {
  const navigate = useNavigate()
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    finishOAuth(window.location.search).then(
      (to) => live && navigate(to, { replace: true }),
      (e) => live && setError(errorText(e)),
    )
    return () => {
      live = false
    }
  }, [navigate])
  return (
    <div className="center-page">
      <div className="signin">
        {error ? (
          <>
            <p className="error">{error}</p>
            <a className="btn btn-block" href="/ui/">Back to sign-in</a>
          </>
        ) : (
          <p>Signing in…</p>
        )}
      </div>
    </div>
  )
}

// Decides what to show: the server's sign-in options come from /api/v1/info, so the UI never hardcodes them.
function Gate() {
  const [auth, setAuth] = useState<AuthState>({ status: 'checking' })

  const check = async (info: Info) => {
    // Here, not where info is first fetched: sign-out clears the cache, and the next sign-in passes through.
    queryClient.setQueryData(['info'], info)
    queryClient.setQueryData(['whoami'], await api.whoami())
    setAuth({ status: 'signed-in', info })
  }

  useEffect(() => {
    let live = true
    setSignedOutHandler(() => {
      resetTitler()
      queryClient.clear()
      setAuth((a) => (a.status === 'signed-in' ? { status: 'signed-out', info: a.info, notice: EXPIRED } : a))
    })
    ;(async () => {
      let info: Info
      try {
        info = await getInfo()
      } catch (e) {
        if (live) setAuth({ status: 'unreachable', message: errorText(e) })
        return
      }
      if (!info.auth.disabled && !loadCredentials()) return live && setAuth({ status: 'signed-out', info })
      try {
        if (live) await check(info)
      } catch (e) {
        if (!live) return
        if (isUnauthorized(e)) setAuth({ status: 'signed-out', info, notice: EXPIRED })
        else setAuth({ status: 'unreachable', message: errorText(e) })
      }
    })()
    return () => {
      live = false
    }
  }, [])

  if (auth.status === 'checking') return <div className="center-page"><span className="tape tape-y brand">kagent</span></div>
  if (auth.status === 'unreachable') {
    return (
      <div className="center-page">
        <div className="signin">
          <p className="error">The server could not be reached: {auth.message}</p>
          <button type="button" className="btn btn-block" onClick={() => window.location.reload()}>Try again</button>
        </div>
      </div>
    )
  }
  if (auth.status === 'signed-out') {
    return <LoginPage info={auth.info} notice={auth.notice} onSignedIn={() => check(auth.info)} />
  }
  const signOut = () => {
    clearCredentials()
    resetTitler()
    clearQueuedMessages()
    queryClient.clear()
    setAuth({ status: 'signed-out', info: auth.info })
  }
  return (
    <Layout>
      <Routes>
        <Route path="/" element={<Navigate to="/chats" replace />} />
        <Route path="/chats" element={<AgentsPage />} />
        <Route path="/chats/new-agent" element={<AgentNewPage />} />
        <Route path="/chats/generate-agent" element={<AgentGeneratePage />} />
        <Route path="/chats/new-template" element={<TemplateNewPage back="/chats" />} />
        <Route path="/chats/templates" element={<TemplatesPage />} />
        <Route path="/chats/templates/new" element={<TemplateNewPage back="/chats/templates" />} />
        <Route path="/chats/templates/:ns/:name" element={<TemplatePage />} />
        <Route path="/chats/templates/:ns/:name/edit" element={<TemplateEditPage home="/chats/templates" />} />
        <Route path="/chats/:ns/:agent" element={<AgentChatsPage />} />
        <Route path="/chats/:ns/:agent/edit" element={<AgentEditPage />} />
        <Route path="/chats/:ns/:agent/:session" element={<ChatPage />} />
        <Route path="/schedules" element={<SchedulesPage />} />
        <Route path="/schedules/new" element={<ScheduleNewPage />} />
        <Route path="/schedules/:id" element={<ScheduleDetailPage />} />
        <Route path="/tools/*" element={<ToolsRoutes />} />
        <Route path="/egress/*" element={<EgressRoutes />} />
        <Route path="/me" element={<MePage info={auth.info} onSignOut={signOut} />} />
        <Route path="*" element={<Navigate to="/chats" replace />} />
      </Routes>
    </Layout>
  )
}
