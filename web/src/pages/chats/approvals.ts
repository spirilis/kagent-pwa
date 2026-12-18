// How a tool approval is answered when one pause asks for several calls: a decision for each (the default), or
// one answer for all of them. Set on Me, kept in this browser.
import { stored } from '../../stored'

const perCall = stored('kagent-pwa.perCallApproval', true, (raw) => raw !== 'false')
export const setPerCallApproval = perCall.set
export const usePerCallApproval = perCall.use

/** The longest reason sent with a rejection. kagent sets no limit; the model reads it, so it stays short. */
export const REASON_MAX = 1000
