// Phone navigation model: four tabs in the clay tab bar; every other page pops out of its rings toggle
// (`MoreDock`), nearest the thumb first. Chats live in the drawer (`ChatsDrawer`), search in the top bar.
import type { ReactNode } from 'react'
import { BookOpen, Blocks, Bot, Boxes, Brain, Clapperboard, Cpu, FolderOpen, Layers, MessageSquare, ScanFace, Sparkles, Trash2, Zap } from 'lucide-react'

export interface Tab {
  to: string
  label: string
  icon: ReactNode
  match: (path: string) => boolean
}

export const TABS: Tab[] = [
  { to: '/', label: 'Chat', icon: <MessageSquare />, match: (p) => p === '/' || p.startsWith('/chat') },
  { to: '/stories', label: 'Stories', icon: <BookOpen />, match: (p) => p.startsWith('/stories') },
  { to: '/canvas', label: 'Create', icon: <Sparkles />, match: (p) => p.startsWith('/canvas') || p.startsWith('/generate') },
  { to: '/characters', label: 'Cast', icon: <ScanFace />, match: (p) => p.startsWith('/characters') }
]

/**
 * The pop-out, top to bottom (the last one sits nearest the toggle). `group` starts a new group under a milled
 * groove. Settings is added by `MoreDock` itself (it's the profile avatar, like the desktop dock).
 */
export const MORE: (Tab & { group?: boolean })[] = [
  { to: '/connectors', label: 'Connectors', icon: <Blocks />, match: (p) => p.startsWith('/connectors') },
  { to: '/models', label: 'Models', icon: <Boxes />, match: (p) => p.startsWith('/models') },
  { to: '/skills', label: 'Skills', icon: <Zap />, match: (p) => p.startsWith('/skills') },
  { to: '/agents', label: 'Agents', icon: <Bot />, match: (p) => p.startsWith('/agents') },
  { to: '/projects', label: 'Projects', icon: <Layers />, match: (p) => p.startsWith('/projects') },
  { to: '/studio', label: 'Studio', icon: <Clapperboard />, match: (p) => p.startsWith('/studio') },
  { to: '/assets', label: 'Assets', icon: <FolderOpen />, match: (p) => p.startsWith('/assets') },
  { to: '/trash', label: 'Trash', icon: <Trash2 />, match: (p) => p.startsWith('/trash') },
  { to: '/mind', label: 'Mind', icon: <Brain />, match: (p) => p.startsWith('/mind') },
  { to: '/phone', label: 'This phone', icon: <Cpu />, match: (p) => p.startsWith('/phone'), group: true }
]

export const SETTINGS_MATCH = (p: string): boolean => p.startsWith('/settings')

/** A page reached from the pop-out (the toggle then shows as the current place). */
export function inMore(path: string): boolean {
  return SETTINGS_MATCH(path) || MORE.some((m) => m.match(path))
}
