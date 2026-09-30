// Where the user is in the app, and a way for tools to move them — set by the shells (desktop `App.tsx` Shell,
// the phone's `MobileShell`) so tools outside React can navigate and describe the current page.
import { useEffect } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { create } from 'zustand'

type Navigate = (to: string) => void

interface AppLocation {
  path: string
  search: string
}

export const useAppLocation = create<AppLocation>(() => ({ path: '/', search: '' }))

let navigator: Navigate | null = null

/** Called by the shell with react-router's `navigate`. */
export function setAppNavigator(fn: Navigate | null): void {
  navigator = fn
}

/** Called by the shell whenever the route changes. */
export function setAppLocation(path: string, search: string): void {
  const cur = useAppLocation.getState()
  if (cur.path !== path || cur.search !== search) useAppLocation.setState({ path, search })
}

/** Open a route (hash router path, e.g. `/studio/music/library/songs`). False when no shell is mounted. */
export function navigateApp(to: string): boolean {
  if (!navigator) return false
  navigator(to)
  return true
}

/** For shells (inside the router): keeps the navigator and the current location up to date. */
export function useAppNavBridge(): void {
  const navigate = useNavigate()
  const { pathname, search } = useLocation()
  useEffect(() => {
    setAppNavigator((to) => void navigate(to))
    return () => setAppNavigator(null)
  }, [navigate])
  useEffect(() => setAppLocation(pathname, search), [pathname, search])
}
