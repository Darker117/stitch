// The built-in agents: Stitch (runs the whole app — the default for every chat and voice chat), Coder (works in a
// workspace) and Director (plans and shoots productions in the video Studio). Created once; the user can edit them
// (not delete them).
import type { AgentDef } from '@shared/agents'
import { DIRECTOR_INSTRUCTIONS } from '@shared/production'
import { db } from '../../store'

const BUILTIN: AgentDef[] = [
  {
    id: 'stitch',
    name: 'Stitch',
    description: 'Runs the whole app for you: pictures, clips, stories, characters, music, voices and settings.',
    icon: 'Sparkles',
    engine: 'dsh',
    instructions: '',
    appTools: 'all',
    approvals: 'ask',
    builtin: 'stitch',
    createdAt: 0,
    updatedAt: 0
  },
  {
    id: 'coder',
    name: 'Coder',
    description: 'Builds and fixes projects in a workspace: writes files, runs commands and tests, explains what it did.',
    icon: 'Code',
    engine: 'dsh',
    instructions:
      'You are a careful software engineer. Work inside the workspace folder. Read before you change things, keep changes focused, run the project’s own checks or tests when there are any, and finish with a short summary of what you changed and how to run it.',
    appTools: ['app', 'library', 'jobs', 'images', 'agents'],
    approvals: 'ask',
    builtin: 'coder',
    createdAt: 0,
    updatedAt: 0
  },
  {
    id: 'director',
    name: 'Director',
    description: 'Plans and shoots music videos, films, episodes, anime and adverts: reference sheets, scenes, shot lists, the right video model per shot, lip sync, the cut.',
    icon: 'Clapperboard',
    engine: 'stitch',
    instructions: DIRECTOR_INSTRUCTIONS,
    appTools: 'all',
    focus: ['director', 'studio', 'video', 'characters', 'images'],
    approvals: 'ask',
    builtin: 'director',
    createdAt: 0,
    updatedAt: 0
  }
]

export function seedAgents(): void {
  const col = db('agents')
  const now = Date.now()
  for (const a of BUILTIN) {
    const had = col.get(a.id)
    if (!had) col.put({ ...a, createdAt: now, updatedAt: now }, true)
    // The tool groups a built-in offers local models up front are the app's (nothing in Agents edits them): keep them current.
    else if (had.builtin && JSON.stringify(had.focus ?? null) !== JSON.stringify(a.focus ?? null)) col.put({ ...had, focus: a.focus, updatedAt: now }, true)
  }
}
