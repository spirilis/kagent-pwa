// /egress/*: egress policies and the agents that select them.
import { Navigate, Route, Routes } from 'react-router'
import { EgressPage, PolicyNewPage, PolicyPage } from './EgressPages'

export function EgressRoutes() {
  return (
    <Routes>
      <Route index element={<EgressPage />} />
      <Route path="new" element={<PolicyNewPage />} />
      <Route path=":ns/:name" element={<PolicyPage />} />
      <Route path="*" element={<Navigate to="/egress" replace />} />
    </Routes>
  )
}
