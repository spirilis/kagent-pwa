// /tools/*: MCP servers and the tools that templates and agents bind.
import { Navigate, Route, Routes } from 'react-router'
import { AgentToolsPage, TemplateToolsPage } from './BindingPages'
import { TemplateEditPage } from '../agents/TemplateNewPage'
import { ServerNewPage } from './ServerNewPage'
import { ServerPage } from './ServerPage'
import { ToolsPage } from './ToolsPage'

export function ToolsRoutes() {
  return (
    <Routes>
      <Route index element={<ToolsPage />} />
      <Route path="servers/new" element={<ServerNewPage />} />
      <Route path="servers/:ns/:name" element={<ServerPage />} />
      <Route path="templates/:ns/:name" element={<TemplateToolsPage />} />
      <Route path="templates/:ns/:name/edit" element={<TemplateEditPage home="/tools/templates" />} />
      <Route path="agents/:ns/:name" element={<AgentToolsPage />} />
      <Route path="*" element={<Navigate to="/tools" replace />} />
    </Routes>
  )
}
