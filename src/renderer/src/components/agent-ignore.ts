// Inside a panel agents don't operate on screen (`data-agent-ignore`: the Director's floating window — they have its
// tools). Popovers, menus, selects and tooltips opened from it portal to <body>, outside that mark, so they read this
// and carry the mark themselves (`components/ui/overlay.tsx`); `lib/agent/ui/snapshot.ts` then skips them too.
import { createContext, useContext } from 'react'

export const AgentIgnore = createContext(false)

/** `data-agent-ignore` for content portaled out of an ignored panel. */
export function useAgentIgnore(): { 'data-agent-ignore'?: true } {
  return useContext(AgentIgnore) ? { 'data-agent-ignore': true } : {}
}
